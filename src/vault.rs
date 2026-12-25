//! How logins rest on this host and how they arrive (SEAM C2). At rest: one
//! sealed file each in the session's `sync/`, under a random key that only the
//! system's password store holds. In flight: HPKE to this host's sealing key.
//!
//! Nothing here formats a login. The types that hold one print only its size.
use crate::grants;
use anyhow::{Context, Result, bail};
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hpke::{Deserializable, Kem as _, OpModeR, Serializable, kem::X25519HkdfSha256 as Kem};
use latch_seam::decode::{b64url_decode, b64url_encode};
use serde_json::{Value as V, json};
use std::{
    collections::BTreeSet,
    fmt, fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;
use zeroize::Zeroizing;

/// The password store's name for this session's key.
const ENTRY: &str = "sync-jars";
const DIR: &str = "sync";
const INFO: &[u8] = b"latch-seam/v1/sync-jar";

/// A login's values, as JSON.
#[derive(Clone)]
pub struct Values(Zeroizing<Vec<u8>>);
impl Values {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(Zeroizing::new(bytes))
    }
    pub fn bytes(&self) -> &[u8] {
        &self.0
    }
}
impl fmt::Debug for Values {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Values({} bytes)", self.0.len())
    }
}

/// The key jars are sealed to. Only the public half is ever shown.
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Sealing {
    pub public: String,
    /// The private half, sealed by the vault.
    private: String,
}
impl fmt::Debug for Sealing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Sealing({})", self.public)
    }
}

pub struct Vault {
    cipher: XChaCha20Poly1305,
    identity: String,
    dir: PathBuf,
}
impl fmt::Debug for Vault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Vault({})", self.identity)
    }
}

/// Asks the password store, in a process of its own (src/secret.rs).
async fn store(dir: &Path, request: V) -> Result<V> {
    let request = Zeroizing::new(request.to_string());
    let mut child = tokio::process::Command::new(std::env::current_exe()?)
        .arg("--password-store")
        .arg(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdin.take().context("No password store")?;
    input.write_all(request.as_bytes()).await?;
    drop(input);
    let out = tokio::time::timeout(Duration::from_secs(30), child.wait_with_output()).await??;
    let reply = Zeroizing::new(out.stdout);
    let reply: V = serde_json::from_slice(&reply).context("The password store gave no answer")?;
    if let Some(why) = reply["error"].as_str() {
        bail!("{why}")
    }
    Ok(reply)
}

impl Vault {
    pub fn new(session: &Path, key: &[u8; 32]) -> Result<Self> {
        let identity = session.file_name().context("No session")?;
        Ok(Self {
            cipher: XChaCha20Poly1305::new(key.into()),
            identity: identity.to_string_lossy().into_owned(),
            dir: session.join(DIR),
        })
    }

    /// The session's vault. With `make`, a key is made if there is none;
    /// without, none is an answer of its own.
    pub async fn open(session: &Path, make: bool) -> Result<Option<Self>> {
        let said = store(session, json!({"op": "read", "backend": ENTRY})).await?;
        let mut key = Zeroizing::new([0u8; 32]);
        if let Some(secret) = said["secret"].as_str() {
            let secret = Zeroizing::new(b64url_decode(secret).ok().unwrap_or_default());
            if secret.len() != key.len() {
                bail!("The key for synced logins is damaged")
            }
            key.copy_from_slice(&secret);
        } else if said["missing"] != true {
            bail!("The password store gave no answer")
        } else if !make {
            return Ok(None);
        } else {
            getrandom::fill(&mut key[..]).map_err(|e| anyhow::anyhow!("No randomness: {e}"))?;
            let secret = Zeroizing::new(b64url_encode(&key[..]));
            store(
                session,
                json!({"op": "put", "backend": ENTRY, "secret": &*secret}),
            )
            .await?;
        }
        Ok(Some(Self::new(session, &key)?))
    }

    /// Binds what is sealed to what it is, so no file stands in for another.
    fn bound(&self, kind: &str, name: &str) -> Vec<u8> {
        let mut out = b"browser-relay sync v1\0".to_vec();
        for field in [self.identity.as_str(), kind, name] {
            out.extend_from_slice(&(field.len() as u32).to_be_bytes());
            out.extend_from_slice(field.as_bytes());
        }
        out
    }

    fn seal(&self, kind: &str, name: &str, plain: &[u8]) -> Result<Vec<u8>> {
        let mut nonce = [0u8; 24];
        getrandom::fill(&mut nonce).map_err(|e| anyhow::anyhow!("No randomness: {e}"))?;
        let aad = self.bound(kind, name);
        let sealed = self
            .cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow::anyhow!("Could not seal"))?;
        Ok([&nonce[..], &sealed].concat())
    }

    fn unseal(&self, kind: &str, name: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let (nonce, sealed) = sealed
            .split_at_checked(24)
            .context("Sealed file is cut off")?;
        let aad = self.bound(kind, name);
        self.cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: sealed,
                    aad: &aad,
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| anyhow::anyhow!("A sealed file does not open"))
    }

    /// Writes a login to a new sealed file and returns its name.
    pub fn save(&self, site: &str, values: &Values) -> Result<String> {
        let name = Uuid::new_v4().to_string();
        let sealed = self.seal(&format!("login {site}"), &name, values.bytes())?;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.dir)?;
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(self.dir.join(&name))?;
        file.write_all(&sealed)?;
        file.sync_all()?;
        fs::File::open(&self.dir)?.sync_all()?;
        Ok(name)
    }

    pub fn load(&self, site: &str, name: &str) -> Result<Values> {
        let sealed = fs::read(self.dir.join(name))?;
        Ok(Values(self.unseal(
            &format!("login {site}"),
            name,
            &sealed,
        )?))
    }

    pub fn sealing(&self) -> Result<Sealing> {
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut seed[..]).map_err(|e| anyhow::anyhow!("No randomness: {e}"))?;
        let (private, public) = Kem::derive_keypair(&seed[..]);
        let public = b64url_encode(&public.to_bytes());
        let private = Zeroizing::new(private.to_bytes().to_vec());
        Ok(Sealing {
            private: b64url_encode(&self.seal("sealing key", &public, &private)?),
            public,
        })
    }

    /// Whether this vault sealed that key.
    pub fn holds(&self, sealing: &Sealing) -> bool {
        b64url_decode(&sealing.private)
            .is_ok_and(|p| self.unseal("sealing key", &sealing.public, &p).is_ok())
    }

    /// Opens a jar a device sealed to `sealing`, or none if it was not sealed
    /// to it for exactly `aad`.
    pub fn open_jar(&self, sealing: &Sealing, enc: &str, ct: &str, aad: &[u8]) -> Option<Values> {
        let private = b64url_decode(&sealing.private).ok()?;
        let private = self.unseal("sealing key", &sealing.public, &private).ok()?;
        let private = <Kem as hpke::Kem>::PrivateKey::from_bytes(&private).ok()?;
        let enc = <Kem as hpke::Kem>::EncappedKey::from_bytes(&b64url_decode(enc).ok()?).ok()?;
        let ct = b64url_decode(ct).ok()?;
        hpke::single_shot_open::<hpke::aead::ChaCha20Poly1305, hpke::kdf::HkdfSha256, Kem>(
            &OpModeR::Base,
            &private,
            &enc,
            INFO,
            &ct,
            aad,
        )
        .ok()
        .map(Values::new)
    }
}

/// Deletes every sealed file the state no longer names. Needs no key, so a
/// removal works while the password store does not.
pub fn sweep(session: &Path, keep: &BTreeSet<&String>) -> Result<()> {
    let dir = session.join(DIR);
    let entries = match fs::read_dir(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    };
    let mut any = false;
    for entry in entries {
        let entry = entry?;
        if !keep.contains(&entry.file_name().to_string_lossy().into_owned()) {
            fs::remove_file(entry.path())?;
            any = true;
        }
    }
    if any {
        fs::File::open(&dir)?.sync_all()?;
    }
    Ok(())
}

/// The data a jar is bound to (SEAM C2): `latch-seam/v1/sync-jar` and a zero
/// byte, then each field after its length.
pub fn jar_aad(kid: &str, site: &str, numbers: [u64; 4]) -> Vec<u8> {
    let mut out = [INFO, b"\0"].concat();
    let numbers = numbers.map(|n| n.to_string());
    let fields = [kid, site]
        .into_iter()
        .chain(numbers.iter().map(String::as_str));
    for field in fields {
        out.extend_from_slice(&(field.len() as u32).to_be_bytes());
        out.extend_from_slice(field.as_bytes());
    }
    out
}

/// This host's Ed25519 key, which latch and paired devices pin.
pub fn host_key(session: &Path) -> Result<ed25519_dalek::SigningKey> {
    let account = session.parent().context("No account directory")?;
    grants::key_file(account, "host.key")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// latch #92: the login login-extension.test.ts seals, with every input fixed.
    #[test]
    fn a_login_opens_as_the_fixed_run_says() {
        let f: Value = serde_json::from_str(include_str!("sync/sealed-jar.json")).unwrap();
        let text = |path: &str| f.pointer(path).unwrap().as_str().unwrap().to_owned();
        let number = |name: &str| f["frame"][name].as_u64().unwrap();
        let numbers = ["epoch", "recipe_version", "logouts", "exported_at_ms"].map(number);
        let (kid, site) = (text("/frame/kid"), text("/frame/site"));
        let aad = jar_aad(&kid, &site, numbers);
        let hex: String = aad.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, text("/aad"));

        let vault = Vault::new(Path::new("/nowhere/demo"), &[7; 32]).unwrap();
        let public = text("/recipient/public");
        let private = b64url_decode(&text("/recipient/private")).unwrap();
        let sealing = Sealing {
            private: b64url_encode(&vault.seal("sealing key", &public, &private).unwrap()),
            public,
        };
        let (enc, ct) = (text("/sealed/enc"), text("/sealed/ct"));
        let opens = |aad: &[u8]| vault.open_jar(&sealing, &enc, &ct, aad);
        assert!(opens(&aad).unwrap().bytes() == text("/plain").as_bytes());
        // Under a frame that says anything else, it does not.
        for i in 0..4 {
            let mut other = numbers;
            other[i] += 1;
            assert!(opens(&jar_aad(&kid, &site, other)).is_none(), "{i}");
        }
        assert!(opens(&jar_aad(&kid, "other.test", numbers)).is_none());
        assert!(opens(&jar_aad("other", &site, numbers)).is_none());
    }
}
