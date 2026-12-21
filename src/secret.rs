//! The password store for generated passwords (issue #33).
//!
//! `browser-relay-core --password-store SESSION_DIR` reads one JSON request on
//! stdin and writes one JSON reply on stdout, then exits. Secrets travel only on
//! those pipes: never in argv, the environment, logs or files in the clear.
//!
//! Backends, chosen once per request:
//! - macOS: the login Keychain through Security.framework.
//! - Linux: the Secret Service (libsecret's D-Bus API, as gnome-keyring or
//!   KeePassXC provide) when one answers; otherwise a file in the session
//!   directory encrypted with a key the service manager hands the service as
//!   the credential `browser-relay-passwords` (`$CREDENTIALS_DIRECTORY`).
//! - With `BROWSER_RELAY_MOCK_KEYCHAIN=1` (tests only; the installed service
//!   never has it) only the encrypted file, so a test never reaches an OS store.
//!
//! A missing or unreachable store is an error, never a fallback to plain text.
use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

/// The name of the service manager credential holding the file key.
pub const CREDENTIAL: &str = "browser-relay-passwords";
const FILE: &str = "passwords.enc";

/// One saved password: an Identity's account on one origin.
pub struct Entry<'a> {
    pub identity: &'a str,
    pub origin: &'a str,
    pub account: &'a str,
}

pub trait Store {
    fn name(&self) -> &'static str;
    fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>>;
    /// Saves a new password. Fails if one is already saved for the entry.
    fn create(&self, entry: &Entry, secret: &str) -> Result<()>;
}

/// The encrypted-file store. The key comes from the service manager, so the
/// file and its key never sit side by side in the session directory.
pub struct Sealed {
    file: PathBuf,
    key: Zeroizing<[u8; 32]>,
}
impl Sealed {
    pub fn open(dir: &Path, credentials: Option<&Path>) -> Result<Self> {
        let credentials = credentials.context(
            "No password store: no Secret Service is running and the service manager provided no key. Run browser-relay up, or start a keyring.",
        )?;
        let material = Zeroizing::new(fs::read(credentials.join(CREDENTIAL)).context(
            "No password store: the service manager provided no browser-relay-passwords key",
        )?);
        if material.len() < 32 {
            bail!("The browser-relay-passwords key is too short")
        }
        let mut hash = Sha256::new();
        hash.update(b"browser-relay passwords v1\0");
        hash.update(&material[..]);
        Ok(Self {
            file: dir.join(FILE),
            key: Zeroizing::new(hash.finalize().into()),
        })
    }
    fn load(&self, identity: &str) -> Result<BTreeMap<String, String>> {
        let raw = match fs::read(&self.file) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(BTreeMap::new());
            }
            Err(e) => return Err(e.into()),
        };
        let v: V = serde_json::from_slice(&raw).context("Unreadable password file")?;
        if v["v"] != 1 {
            bail!("Unsupported password file")
        }
        let nonce = STANDARD.decode(v["nonce"].as_str().unwrap_or(""))?;
        let data = STANDARD.decode(v["data"].as_str().unwrap_or(""))?;
        if nonce.len() != 24 {
            bail!("Unreadable password file")
        }
        let plain = Zeroizing::new(
            XChaCha20Poly1305::new((&*self.key).into())
                .decrypt(
                    XNonce::from_slice(&nonce),
                    Payload {
                        msg: &data,
                        aad: identity.as_bytes(),
                    },
                )
                .ok()
                .context("The password file does not open with this key")?,
        );
        Ok(serde_json::from_slice(&plain)?)
    }
    fn save(&self, identity: &str, map: &BTreeMap<String, String>) -> Result<()> {
        let plain = Zeroizing::new(serde_json::to_vec(map)?);
        let mut nonce = [0u8; 24];
        getrandom::fill(&mut nonce).map_err(|e| anyhow::anyhow!("{e}"))?;
        let data = XChaCha20Poly1305::new((&*self.key).into())
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: identity.as_bytes(),
                },
            )
            .ok()
            .context("Encryption failed")?;
        let body = json!({"v":1,"nonce":STANDARD.encode(nonce),"data":STANDARD.encode(data)});
        let tmp = self.file.with_extension("tmp");
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(body.to_string().as_bytes())?;
        f.sync_all()?;
        fs::rename(tmp, &self.file)?;
        Ok(())
    }
}
fn key(entry: &Entry) -> String {
    format!("{} {}", entry.origin, entry.account)
}
impl Store for Sealed {
    fn name(&self) -> &'static str {
        "credential"
    }
    fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>> {
        Ok(self
            .load(entry.identity)?
            .get(&key(entry))
            .map(|s| Zeroizing::new(s.clone())))
    }
    fn create(&self, entry: &Entry, secret: &str) -> Result<()> {
        let mut map = self.load(entry.identity)?;
        if map.contains_key(&key(entry)) {
            bail!("exists")
        }
        map.insert(key(entry), secret.into());
        self.save(entry.identity, &map)
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use super::*;
    use security_framework::passwords;
    const NOT_FOUND: i32 = -25300; // errSecItemNotFound
    pub struct Keychain;
    fn service(entry: &Entry) -> String {
        format!("Browser Relay ({})", entry.identity)
    }
    impl Store for Keychain {
        fn name(&self) -> &'static str {
            "keychain"
        }
        fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>> {
            match passwords::get_generic_password(&service(entry), &key(entry)) {
                Ok(bytes) => Ok(Some(Zeroizing::new(String::from_utf8(bytes)?))),
                Err(e) if e.code() == NOT_FOUND => Ok(None),
                Err(e) => bail!("The Keychain refused: {e}"),
            }
        }
        fn create(&self, entry: &Entry, secret: &str) -> Result<()> {
            if self.read(entry)?.is_some() {
                bail!("exists")
            }
            passwords::set_generic_password(&service(entry), &key(entry), secret.as_bytes())
                .map_err(|e| anyhow::anyhow!("The Keychain refused: {e}"))
        }
    }
}

#[cfg(target_os = "linux")]
pub mod secret_service {
    use super::*;
    use ::secret_service::{EncryptionType, blocking::SecretService};
    use std::collections::HashMap;
    pub struct Service(SecretService<'static>);
    impl Service {
        /// None when no Secret Service answers on the session bus.
        pub fn connect() -> Option<Self> {
            let service = SecretService::connect(EncryptionType::Dh).ok()?;
            service.get_default_collection().ok()?;
            Some(Self(service))
        }
    }
    fn attributes<'a>(entry: &'a Entry) -> HashMap<&'a str, &'a str> {
        HashMap::from([
            ("application", "browser-relay"),
            ("identity", entry.identity),
            ("origin", entry.origin),
            ("account", entry.account),
        ])
    }
    impl Store for Service {
        fn name(&self) -> &'static str {
            "secret-service"
        }
        fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>> {
            let found = self.0.search_items(attributes(entry))?;
            if !found.locked.is_empty() {
                bail!("The keyring is locked. Unlock it, then try again.")
            }
            match found.unlocked.first() {
                None => Ok(None),
                Some(item) => Ok(Some(Zeroizing::new(String::from_utf8(item.get_secret()?)?))),
            }
        }
        fn create(&self, entry: &Entry, secret: &str) -> Result<()> {
            let collection = self.0.get_default_collection()?;
            // Never unlock here: that would prompt on a screen nobody may watch.
            if collection.is_locked()? {
                bail!("The keyring is locked. Unlock it, then try again.")
            }
            if self.read(entry)?.is_some() {
                bail!("exists")
            }
            collection.create_item(
                &format!("Browser Relay: {} {}", entry.origin, entry.account),
                attributes(entry),
                secret.as_bytes(),
                false,
                "text/plain",
            )?;
            Ok(())
        }
    }
}

/// The store this process would use for the session directory `dir`.
pub fn store(dir: &Path) -> Result<Box<dyn Store>> {
    let credentials = std::env::var_os("CREDENTIALS_DIRECTORY").map(PathBuf::from);
    if std::env::var_os("BROWSER_RELAY_MOCK_KEYCHAIN").is_some_and(|v| v == "1") {
        return Ok(Box::new(Sealed::open(dir, credentials.as_deref())?));
    }
    #[cfg(target_os = "macos")]
    return Ok(Box::new(keychain::Keychain));
    #[cfg(target_os = "linux")]
    {
        if let Some(service) = secret_service::Service::connect() {
            return Ok(Box::new(service));
        }
        Ok(Box::new(Sealed::open(dir, credentials.as_deref())?))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    bail!("No password store on this platform")
}

/// Origins are written by the driver from the page's frame tree; this checks
/// only that they are the shape it writes.
fn valid(entry: &Entry) -> bool {
    let printable = |s: &str| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control);
    printable(entry.identity)
        && printable(entry.account)
        && printable(entry.origin)
        && entry
            .origin
            .strip_prefix("https://")
            .or_else(|| entry.origin.strip_prefix("http://"))
            .is_some_and(|host| !host.is_empty() && !host.contains('/'))
}

pub fn handle(store: &dyn Store, identity: &str, request: &V) -> V {
    let entry = Entry {
        identity,
        origin: request["origin"].as_str().unwrap_or(""),
        account: request["account"].as_str().unwrap_or(""),
    };
    if !valid(&entry) {
        return json!({"error":"Invalid password entry"});
    }
    let outcome = match request["op"].as_str() {
        Some("read") => store.read(&entry).map(|found| match found {
            Some(secret) => json!({"secret":&*secret}),
            None => json!({"missing":true}),
        }),
        Some("create") => match request["secret"].as_str() {
            Some(secret) if (12..=128).contains(&secret.len()) => store
                .create(&entry, secret)
                .and_then(|()| match store.read(&entry)? {
                    // Read it back, so a store that drops writes fails before typing.
                    Some(saved) if *saved == secret => Ok(json!({"stored":store.name()})),
                    _ => bail!("The password store did not keep the password"),
                })
                .or_else(|e| {
                    if e.to_string() == "exists" {
                        Ok(json!({"exists":true}))
                    } else {
                        Err(e)
                    }
                }),
            _ => Ok(json!({"error":"Invalid password"})),
        },
        _ => Ok(json!({"error":"Unknown password store operation"})),
    };
    // Errors name the store's problem, never the secret.
    outcome.unwrap_or_else(|e| json!({"error":e.to_string()}))
}

/// `browser-relay-core --password-store SESSION_DIR`
pub fn main(dir: &Path) -> Result<()> {
    let identity = dir
        .file_name()
        .and_then(|n| n.to_str())
        .context("Invalid session directory")?
        .to_owned();
    let mut input = Zeroizing::new(String::new());
    std::io::stdin().take(4096).read_to_string(&mut input)?;
    let request: V = serde_json::from_str(&input).context("Invalid request")?;
    let reply = match store(dir) {
        Ok(store) => handle(&*store, &identity, &request),
        Err(e) => json!({"error":e.to_string()}),
    };
    let reply = Zeroizing::new(reply.to_string());
    let mut out = std::io::stdout().lock();
    out.write_all(reply.as_bytes())?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(dir.join("creds")).unwrap();
        dir
    }
    fn request(op: &str, secret: Option<&str>) -> V {
        let mut v = json!({"op":op,"origin":"https://example.test","account":"a@example.test"});
        if let Some(secret) = secret {
            v["secret"] = json!(secret);
        }
        v
    }

    #[test]
    fn sealed_file_round_trips_and_never_overwrites() -> Result<()> {
        let dir = temp();
        fs::write(dir.join("creds").join(CREDENTIAL), [7u8; 32])?;
        let store = Sealed::open(&dir, Some(&dir.join("creds")))?;
        let secret = "Correct-Horse-9-Battery";
        assert_eq!(
            handle(&store, "demo", &request("read", None)),
            json!({"missing":true})
        );
        assert_eq!(
            handle(&store, "demo", &request("create", Some(secret))),
            json!({"stored":"credential"})
        );
        assert_eq!(
            handle(
                &store,
                "demo",
                &request("create", Some("Another-1-password"))
            ),
            json!({"exists":true})
        );
        assert_eq!(
            handle(&store, "demo", &request("read", None)),
            json!({"secret":secret})
        );
        // At rest the file holds neither the secret nor the account in the clear.
        let disk = fs::read_to_string(dir.join(FILE))?;
        assert!(!disk.contains(secret) && !disk.contains("example.test"));
        // Another Identity, or another key, cannot open it.
        assert!(handle(&store, "other", &request("read", None))["error"].is_string());
        fs::write(dir.join("creds").join(CREDENTIAL), [8u8; 32])?;
        let wrong = Sealed::open(&dir, Some(&dir.join("creds")))?;
        assert!(handle(&wrong, "demo", &request("read", None))["error"].is_string());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn missing_or_weak_key_fails_closed() -> Result<()> {
        let dir = temp();
        assert!(Sealed::open(&dir, None).is_err());
        assert!(Sealed::open(&dir, Some(&dir.join("creds"))).is_err());
        fs::write(dir.join("creds").join(CREDENTIAL), [1u8; 31])?;
        assert!(Sealed::open(&dir, Some(&dir.join("creds"))).is_err());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn rejects_malformed_entries_and_secrets() -> Result<()> {
        let dir = temp();
        fs::write(dir.join("creds").join(CREDENTIAL), [7u8; 32])?;
        let store = Sealed::open(&dir, Some(&dir.join("creds")))?;
        for bad in [
            json!({"op":"read","origin":"https://a.test/path","account":"x"}),
            json!({"op":"read","origin":"file:///etc","account":"x"}),
            json!({"op":"read","origin":"https://a.test","account":""}),
            json!({"op":"read","origin":"https://a.test","account":"a\nb"}),
            json!({"op":"create","origin":"https://a.test","account":"x","secret":"short"}),
            json!({"op":"delete","origin":"https://a.test","account":"x"}),
        ] {
            assert!(handle(&store, "demo", &bad)["error"].is_string(), "{bad}");
        }
        assert!(!dir.join(FILE).exists());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    /// Run in CI under dbus-run-session with an unlocked gnome-keyring:
    /// `cargo test -- --ignored secret_service_round_trip`.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn secret_service_round_trip() -> Result<()> {
        let store = secret_service::Service::connect().context("No Secret Service")?;
        let account = uuid::Uuid::new_v4().to_string();
        let entry = json!({"origin":"https://example.test","account":account});
        let mut create = entry.clone();
        create["op"] = json!("create");
        create["secret"] = json!("Correct-Horse-9-Battery");
        assert_eq!(
            handle(&store, "ci", &create),
            json!({"stored":"secret-service"})
        );
        assert_eq!(handle(&store, "ci", &create), json!({"exists":true}));
        let mut read = entry;
        read["op"] = json!("read");
        assert_eq!(
            handle(&store, "ci", &read),
            json!({"secret":"Correct-Horse-9-Battery"})
        );
        Ok(())
    }
}
