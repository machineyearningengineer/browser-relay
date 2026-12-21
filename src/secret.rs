//! The password store for generated passwords (issue #33).
//!
//! `browser-relay-core --password-store SESSION_DIR` reads one JSON request on
//! stdin and writes one JSON reply on stdout, then exits. Secrets travel only on
//! those pipes: never in argv, the environment, logs or files in the clear.
//!
//! Backends:
//! - macOS: the login Keychain through Security.framework.
//! - Linux: the Secret Service (libsecret's D-Bus API, as gnome-keyring or
//!   KeePassXC provide) when one is running or activatable; otherwise a file in
//!   the session directory sealed with a key the service manager hands the
//!   service as the credential `browser-relay-passwords`
//!   (`$CREDENTIALS_DIRECTORY`). The first saved password records which one
//!   the Identity uses, and later requests use only that one, so a keyring that
//!   is briefly unreachable never splits passwords across two stores.
//! - With `BROWSER_RELAY_MOCK_KEYCHAIN=1` (tests only; the installed service
//!   never has it) only the sealed file, so a test never reaches an OS store.
//!
//! One request at a time per session directory, under `passwords.lock`. A
//! missing, locked or failing store is an error, never a fallback.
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
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

/// The name of the service manager credential holding the file key.
pub const CREDENTIAL: &str = "browser-relay-passwords";
const FILE: &str = "passwords.enc";
/// Which backend this Identity's passwords live in, once one is saved.
const CHOICE: &str = "password-store";
const LOCK: &str = "passwords.lock";
const EXISTS: &str = "exists";

/// One saved password: an Identity's account on one origin.
pub struct Entry<'a> {
    pub identity: &'a str,
    pub origin: &'a str,
    pub account: &'a str,
}

pub trait Store {
    fn name(&self) -> &'static str;
    fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>>;
    /// Saves a new password. Fails with "exists" if one is already saved.
    fn create(&self, entry: &Entry, secret: &str) -> Result<()>;
}

/// The sealed-file store. The key comes from the service manager, so the
/// file and its key never sit side by side in the session directory.
pub struct Sealed {
    dir: PathBuf,
    key: Zeroizing<[u8; 32]>,
    // Passwords were saved here before: a missing file is a loss, not empty.
    kept: bool,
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
            dir: dir.to_owned(),
            key: Zeroizing::new(hash.finalize().into()),
            kept: false,
        })
    }
    /// For a store this browser already saved passwords in.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub fn kept(mut self) -> Self {
        self.kept = true;
        self
    }
    fn load(&self, identity: &str) -> Result<BTreeMap<String, String>> {
        let raw = match fs::read(self.dir.join(FILE)) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !self.kept => {
                return Ok(BTreeMap::new());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                bail!("The file of saved passwords is gone. Restore {FILE} from a backup.")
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
        durable_write(&self.dir, FILE, body.to_string().as_bytes())
    }
}

/// Writes a private file under a name no one else uses, then renames it over
/// `name` and syncs the directory, so a crash leaves the old file or the new.
fn durable_write(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let tmp = dir.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    let written = (|| {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, dir.join(name))?;
        fs::File::open(dir)?.sync_all()
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    Ok(written?)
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
            bail!(EXISTS)
        }
        map.insert(key(entry), secret.into());
        self.save(entry.identity, &map)
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use super::*;
    use core_foundation::data::CFData;
    use security_framework::{
        item::{ItemAddOptions, ItemAddValue, ItemClass},
        passwords,
    };
    const NOT_FOUND: i32 = -25300; // errSecItemNotFound
    const DUPLICATE: i32 = -25299; // errSecDuplicateItem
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
        /// Add only: an existing item is never updated.
        fn create(&self, entry: &Entry, secret: &str) -> Result<()> {
            let mut item = ItemAddOptions::new(ItemAddValue::Data {
                class: ItemClass::generic_password(),
                data: CFData::from_buffer(secret.as_bytes()),
            });
            item.set_service(service(entry))
                .set_account_name(key(entry))
                .set_label(format!("Browser Relay: {}", key(entry)));
            match item.add() {
                Ok(()) => Ok(()),
                Err(e) if e.code() == DUPLICATE => bail!(EXISTS),
                Err(e) => bail!("The Keychain refused: {e}"),
            }
        }
    }
}

/// A minimal Secret Service client over D-Bus. It opens a "plain" session
/// (the session bus is a private socket of this user) and never runs a
/// prompt: a request that needs one is dismissed and refused.
#[cfg(target_os = "linux")]
pub mod secret_service {
    use super::*;
    use std::collections::HashMap;
    use zbus::{
        blocking::{Connection, fdo::DBusProxy},
        zvariant::{OwnedObjectPath, OwnedValue, Value},
    };
    const DEST: &str = "org.freedesktop.secrets";
    const PATH: &str = "/org/freedesktop/secrets";
    const SERVICE: &str = "org.freedesktop.Secret.Service";
    const COLLECTION: &str = "org.freedesktop.Secret.Collection";
    type Secret = (OwnedObjectPath, Vec<u8>, Vec<u8>, String);
    pub struct Service {
        conn: Connection,
        session: OwnedObjectPath,
    }
    impl Service {
        /// None only when no Secret Service runs or can be started on this
        /// user's session bus. Any other failure is an error.
        pub fn probe() -> Result<Option<Self>> {
            // No session bus at all is the one absence known without asking.
            // try_exists: a directory that cannot be read is an error, not "no bus".
            let socket = match std::env::var_os("XDG_RUNTIME_DIR") {
                Some(d) => Path::new(&d)
                    .join("bus")
                    .try_exists()
                    .context("Cannot check the session bus")?,
                None => false,
            };
            if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() && !socket {
                return Ok(None);
            }
            let conn = Connection::session()
                .context("The session bus did not answer, so the keyring cannot be checked")?;
            let bus = DBusProxy::new(&conn)?;
            let running = bus.name_has_owner(DEST.try_into()?)?;
            let activatable = bus
                .list_activatable_names()?
                .iter()
                .any(|n| n.as_str() == DEST);
            if !running && !activatable {
                return Ok(None);
            }
            let (_, session): (OwnedValue, OwnedObjectPath) = conn
                .call_method(
                    Some(DEST),
                    PATH,
                    Some(SERVICE),
                    "OpenSession",
                    &("plain", Value::from("")),
                )
                .context("The keyring did not open a session")?
                .body()
                .deserialize()?;
            Ok(Some(Self { conn, session }))
        }
        fn call<B, R>(&self, path: &str, iface: &str, method: &str, body: &B) -> Result<R>
        where
            B: serde::ser::Serialize + zbus::zvariant::DynamicType,
            R: for<'d> zbus::zvariant::DynamicDeserialize<'d>,
        {
            Ok(self
                .conn
                .call_method(Some(DEST), path, Some(iface), method, body)?
                .body()
                .deserialize()?)
        }
        fn default_collection(&self) -> Result<OwnedObjectPath> {
            let path: OwnedObjectPath = self.call(PATH, SERVICE, "ReadAlias", &("default",))?;
            if path.as_str() == "/" {
                bail!("The keyring has no default collection. Create one, then try again.")
            }
            let locked: OwnedValue = self.call(
                path.as_str(),
                "org.freedesktop.DBus.Properties",
                "Get",
                &(COLLECTION, "Locked"),
            )?;
            if bool::try_from(locked)? {
                bail!("The keyring is locked. Unlock it, then try again.")
            }
            Ok(path)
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
            let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
                self.call(PATH, SERVICE, "SearchItems", &(attributes(entry),))?;
            if !locked.is_empty() {
                bail!("The keyring is locked. Unlock it, then try again.")
            }
            let Some(item) = unlocked.first() else {
                return Ok(None);
            };
            let found: HashMap<OwnedObjectPath, Secret> =
                self.call(PATH, SERVICE, "GetSecrets", &(vec![item], &self.session))?;
            let (_, _, value, _) = found.get(item).context("The keyring returned no secret")?;
            Ok(Some(Zeroizing::new(String::from_utf8(value.clone())?)))
        }
        fn create(&self, entry: &Entry, secret: &str) -> Result<()> {
            let collection = self.default_collection()?;
            if self.read(entry)?.is_some() {
                bail!(EXISTS)
            }
            let label = format!("Browser Relay: {}", key(entry));
            let properties: HashMap<&str, Value> = HashMap::from([
                (
                    "org.freedesktop.Secret.Item.Label",
                    Value::from(label.as_str()),
                ),
                (
                    "org.freedesktop.Secret.Item.Attributes",
                    Value::from(attributes(entry)),
                ),
            ]);
            let value = Zeroizing::new(secret.as_bytes().to_vec());
            let (item, prompt): (OwnedObjectPath, OwnedObjectPath) = self.call(
                collection.as_str(),
                COLLECTION,
                "CreateItem",
                &(
                    properties,
                    (&self.session, Vec::<u8>::new(), &*value, "text/plain"),
                    false,
                ),
            )?;
            if item.as_str() == "/" {
                // Never show a prompt on a screen nobody may watch.
                let _ = self.call::<_, ()>(
                    prompt.as_str(),
                    "org.freedesktop.Secret.Prompt",
                    "Dismiss",
                    &(),
                );
                bail!("The keyring wants a prompt. Unlock it, then try again.")
            }
            Ok(())
        }
    }
}

fn mocked() -> bool {
    std::env::var_os("BROWSER_RELAY_MOCK_KEYCHAIN").is_some_and(|v| v == "1")
}

/// The store this Identity uses.
pub fn store(dir: &Path) -> Result<Box<dyn Store>> {
    let credentials = std::env::var_os("CREDENTIALS_DIRECTORY").map(PathBuf::from);
    if mocked() {
        return Ok(Box::new(Sealed::open(dir, credentials.as_deref())?));
    }
    #[cfg(target_os = "macos")]
    return Ok(Box::new(keychain::Keychain));
    #[cfg(target_os = "linux")]
    {
        let chosen = match fs::read_to_string(dir.join(CHOICE)) {
            Ok(name) => Some(name.trim().to_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        match chosen.as_deref() {
            Some("credential") => Ok(Box::new(Sealed::open(dir, credentials.as_deref())?.kept())),
            Some("secret-service") => Ok(Box::new(
                secret_service::Service::probe()?
                    .context("The keyring that holds this browser's passwords is not running")?,
            )),
            Some(_) => bail!("Unknown password store recorded for this browser"),
            // A file without a record: a save that stopped before recording.
            None if dir.join(FILE).exists() => {
                Ok(Box::new(Sealed::open(dir, credentials.as_deref())?.kept()))
            }
            None => match secret_service::Service::probe()? {
                Some(service) => Ok(Box::new(service)),
                None => Ok(Box::new(Sealed::open(dir, credentials.as_deref())?)),
            },
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    bail!("No password store on this platform")
}

/// Origins are written by the driver from the page's frame tree; this checks
/// only that they are the shape it writes.
fn valid(entry: &Entry) -> bool {
    // 1024 bytes holds the 200 characters the tool allows, in any script.
    let printable = |s: &str| !s.is_empty() && s.len() <= 1024 && !s.chars().any(char::is_control);
    printable(entry.identity)
        && printable(entry.account)
        && printable(entry.origin)
        && entry
            .origin
            .strip_prefix("https://")
            .or_else(|| entry.origin.strip_prefix("http://"))
            .is_some_and(|host| !host.is_empty() && !host.contains('/'))
}

fn create(dir: &Path, store: &dyn Store, entry: &Entry, secret: &str) -> Result<V> {
    // Later requests use only this store. A keyring is recorded before its
    // first item, so an interrupted save never leaves an item unrecorded; the
    // sealed file records itself by existing.
    let record = |name: &str| -> Result<()> {
        if !mocked() && !dir.join(CHOICE).exists() {
            durable_write(dir, CHOICE, name.as_bytes())?;
        }
        Ok(())
    };
    if store.name() == "secret-service" {
        record(store.name())?;
    }
    match store.create(entry, secret) {
        Err(e) if e.to_string() == EXISTS => return Ok(json!({"exists":true})),
        other => other?,
    }
    // Read it back, so a store that drops writes fails before typing.
    match store.read(entry)? {
        Some(saved) if *saved == secret => {}
        _ => bail!("The password store did not keep the password"),
    }
    record(store.name())?;
    Ok(json!({"stored":store.name()}))
}

/// Answers one request. The caller holds the session's lock.
pub fn handle(dir: &Path, store: &dyn Store, identity: &str, request: &V) -> V {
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
            Some(secret) if (12..=128).contains(&secret.len()) => {
                create(dir, store, &entry, secret)
            }
            _ => Ok(json!({"error":"Invalid password"})),
        },
        _ => Ok(json!({"error":"Unknown password store operation"})),
    };
    // Errors name the store's problem, never the secret.
    outcome.unwrap_or_else(|e| json!({"error":e.to_string()}))
}

/// Holds the session's password lock, waiting up to ten seconds for another
/// request to finish.
fn lock(dir: &Path) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(dir.join(LOCK))?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Err(fs::TryLockError::WouldBlock) => bail!("The password store is busy"),
            Err(e) => return Err(e.into()),
        }
    }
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
    let reply = match lock(dir).and_then(|held| Ok((held, store(dir)?))) {
        Ok((_held, store)) => handle(dir, &*store, &identity, &request),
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
    fn sealed(dir: &Path) -> Sealed {
        fs::write(dir.join("creds").join(CREDENTIAL), [7u8; 32]).unwrap();
        Sealed::open(dir, Some(&dir.join("creds"))).unwrap()
    }

    #[test]
    fn sealed_file_round_trips_and_never_overwrites() -> Result<()> {
        let dir = temp();
        let store = sealed(&dir);
        let secret = "Correct-Horse-9-Battery";
        let run = |v: &V| handle(&dir, &store, "demo", v);
        assert_eq!(run(&request("read", None)), json!({"missing":true}));
        assert_eq!(
            run(&request("create", Some(secret))),
            json!({"stored":"credential"})
        );
        assert_eq!(
            run(&request("create", Some("Another-1-password"))),
            json!({"exists":true})
        );
        assert_eq!(run(&request("read", None)), json!({"secret":secret}));
        // At rest the file holds neither the secret nor the account in the clear.
        let disk = fs::read_to_string(dir.join(FILE))?;
        assert!(!disk.contains(secret) && !disk.contains("example.test"));
        // Another Identity, or another key, cannot open it.
        assert!(handle(&dir, &store, "other", &request("read", None))["error"].is_string());
        fs::write(dir.join("creds").join(CREDENTIAL), [8u8; 32])?;
        let wrong = Sealed::open(&dir, Some(&dir.join("creds")))?;
        assert!(handle(&dir, &wrong, "demo", &request("read", None))["error"].is_string());
        // No temporary file is left behind.
        let names: Vec<_> = fs::read_dir(&dir)?
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert!(names.iter().all(|n| !n.ends_with(".tmp")), "{names:?}");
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
    fn a_lost_file_of_kept_passwords_refuses() -> Result<()> {
        let dir = temp();
        let request = json!({"op":"create","origin":"https://a.test","account":"x","secret":"Aa1!aaaaaaaaaaaa"});
        assert_eq!(
            handle(&dir, &sealed(&dir), "id", &request)["stored"],
            "credential"
        );
        fs::remove_file(dir.join(FILE))?;
        let kept = sealed(&dir).kept();
        let read = json!({"op":"read","origin":"https://a.test","account":"x"});
        assert!(
            handle(&dir, &kept, "id", &read)["error"]
                .as_str()
                .unwrap()
                .contains("gone")
        );
        assert!(handle(&dir, &kept, "id", &request)["error"].is_string());
        assert!(!dir.join(FILE).exists());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn rejects_malformed_entries_and_secrets() -> Result<()> {
        let dir = temp();
        let store = sealed(&dir);
        for bad in [
            json!({"op":"read","origin":"https://a.test/path","account":"x"}),
            json!({"op":"read","origin":"file:///etc","account":"x"}),
            json!({"op":"read","origin":"http://","account":"x"}),
            json!({"op":"read","origin":"https://a.test","account":""}),
            json!({"op":"read","origin":"https://a.test","account":"a\nb"}),
            json!({"op":"create","origin":"https://a.test","account":"x","secret":"short"}),
            json!({"op":"delete","origin":"https://a.test","account":"x"}),
        ] {
            assert!(
                handle(&dir, &store, "demo", &bad)["error"].is_string(),
                "{bad}"
            );
        }
        assert!(!dir.join(FILE).exists());
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    /// A store that says it saved and then returns something else.
    struct Forgetful;
    impl Store for Forgetful {
        fn name(&self) -> &'static str {
            "forgetful"
        }
        fn read(&self, _: &Entry) -> Result<Option<Zeroizing<String>>> {
            Ok(Some(Zeroizing::new("something-else-1".into())))
        }
        fn create(&self, _: &Entry, _: &str) -> Result<()> {
            Ok(())
        }
    }
    #[test]
    fn a_store_that_does_not_keep_the_password_fails() {
        let dir = temp();
        let reply = handle(
            &dir,
            &Forgetful,
            "demo",
            &request("create", Some("Correct-Horse-9-Battery")),
        );
        assert_eq!(
            reply,
            json!({"error":"The password store did not keep the password"})
        );
        assert!(!dir.join(CHOICE).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    /// Overlapping helpers, as a retry or a second driver would start them:
    /// every acknowledged password stays readable.
    #[test]
    fn concurrent_saves_keep_every_password() -> Result<()> {
        let dir = temp();
        let creds = dir.join("creds");
        fs::write(creds.join(CREDENTIAL), [7u8; 32])?;
        let threads: Vec<_> = (0..16)
            .map(|i| {
                let (dir, creds) = (dir.clone(), creds.clone());
                std::thread::spawn(move || {
                    let _held = lock(&dir).unwrap();
                    let store = Sealed::open(&dir, Some(&creds)).unwrap();
                    let mut v = request("create", Some(&format!("Password-number-{i:02}")));
                    v["account"] = json!(format!("user{i}@example.test"));
                    handle(&dir, &store, "demo", &v)
                })
            })
            .collect();
        for t in threads {
            assert_eq!(t.join().unwrap(), json!({"stored":"credential"}));
        }
        let store = sealed(&dir);
        for i in 0..16 {
            let mut v = request("read", None);
            v["account"] = json!(format!("user{i}@example.test"));
            assert_eq!(
                handle(&dir, &store, "demo", &v),
                json!({"secret":format!("Password-number-{i:02}")})
            );
        }
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    /// Run in CI under dbus-run-session with an unlocked gnome-keyring:
    /// `cargo test -- --ignored secret_service_round_trip`.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore]
    fn secret_service_round_trip() -> Result<()> {
        let dir = temp();
        let store = secret_service::Service::probe()?.context("No Secret Service")?;
        let account = uuid::Uuid::new_v4().to_string();
        let entry = json!({"origin":"https://example.test","account":account});
        let mut create = entry.clone();
        create["op"] = json!("create");
        create["secret"] = json!("Correct-Horse-9-Battery");
        assert_eq!(
            handle(&dir, &store, "ci", &create),
            json!({"stored":"secret-service"})
        );
        assert_eq!(handle(&dir, &store, "ci", &create), json!({"exists":true}));
        assert_eq!(fs::read_to_string(dir.join(CHOICE))?, "secret-service");
        let mut read = entry;
        read["op"] = json!("read");
        assert_eq!(
            handle(&dir, &store, "ci", &read),
            json!({"secret":"Correct-Horse-9-Battery"})
        );
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
