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
//! The store also holds the Identity's backend secrets, a connection URL or a
//! provider key (PLAN R6), in a namespace of their own: a request names either
//! a page's `origin` and `account` or a `backend` secret, never both, so no page
//! can reach them, whatever its origin. They can be replaced and deleted; a
//! saved password cannot.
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

/// A secret of the Identity's own browser backend, such as a provider's key.
pub struct Backend<'a> {
    pub identity: &'a str,
    pub name: &'a str,
}

pub trait Store {
    fn name(&self) -> &'static str;
    fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>>;
    /// Saves a new password. Fails with "exists" if one is already saved.
    fn create(&self, entry: &Entry, secret: &str) -> Result<()>;
    fn read_backend(&self, backend: &Backend) -> Result<Option<Zeroizing<String>>>;
    /// Saves a backend secret over any earlier one.
    fn put_backend(&self, backend: &Backend, secret: &str) -> Result<()>;
    /// Deletes a backend secret. One that is not there is not an error.
    fn delete_backend(&self, backend: &Backend) -> Result<()>;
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
/// Never a page's key: that starts with http (see `valid`).
fn backend_key(backend: &Backend) -> String {
    format!("backend {}", backend.name)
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
    fn read_backend(&self, backend: &Backend) -> Result<Option<Zeroizing<String>>> {
        Ok(self
            .load(backend.identity)?
            .remove(&backend_key(backend))
            .map(Zeroizing::new))
    }
    fn put_backend(&self, backend: &Backend, secret: &str) -> Result<()> {
        let mut map = self.load(backend.identity)?;
        map.insert(backend_key(backend), secret.into());
        self.save(backend.identity, &map)
    }
    fn delete_backend(&self, backend: &Backend) -> Result<()> {
        let mut map = self.load(backend.identity)?;
        match map.remove(&backend_key(backend)) {
            Some(_) => self.save(backend.identity, &map),
            None => Ok(()),
        }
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
    fn backend_service(backend: &Backend) -> String {
        format!("Browser Relay backend ({})", backend.identity)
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
        fn read_backend(&self, backend: &Backend) -> Result<Option<Zeroizing<String>>> {
            match passwords::get_generic_password(&backend_service(backend), backend.name) {
                Ok(bytes) => Ok(Some(Zeroizing::new(String::from_utf8(bytes)?))),
                Err(e) if e.code() == NOT_FOUND => Ok(None),
                Err(e) => bail!("The Keychain refused: {e}"),
            }
        }
        fn put_backend(&self, backend: &Backend, secret: &str) -> Result<()> {
            passwords::set_generic_password(
                &backend_service(backend),
                backend.name,
                secret.as_bytes(),
            )
            .map_err(|e| anyhow::anyhow!("The Keychain refused: {e}"))
        }
        fn delete_backend(&self, backend: &Backend) -> Result<()> {
            match passwords::delete_generic_password(&backend_service(backend), backend.name) {
                Ok(()) => Ok(()),
                Err(e) if e.code() == NOT_FOUND => Ok(()),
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
    /// Another `application`, so a search for a page's password never matches.
    fn backend_attributes<'a>(backend: &'a Backend) -> HashMap<&'a str, &'a str> {
        HashMap::from([
            ("application", "browser-relay-backend"),
            ("identity", backend.identity),
            ("name", backend.name),
        ])
    }
    impl Service {
        fn search(&self, attributes: HashMap<&str, &str>) -> Result<Vec<OwnedObjectPath>> {
            let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
                self.call(PATH, SERVICE, "SearchItems", &(attributes,))?;
            if !locked.is_empty() {
                bail!("The keyring is locked. Unlock it, then try again.")
            }
            Ok(unlocked)
        }
        fn lookup(&self, attributes: HashMap<&str, &str>) -> Result<Option<Zeroizing<String>>> {
            let unlocked = self.search(attributes)?;
            let Some(item) = unlocked.first() else {
                return Ok(None);
            };
            let found: HashMap<OwnedObjectPath, Secret> =
                self.call(PATH, SERVICE, "GetSecrets", &(vec![item], &self.session))?;
            let (_, _, value, _) = found.get(item).context("The keyring returned no secret")?;
            Ok(Some(Zeroizing::new(String::from_utf8(value.clone())?)))
        }
        /// Never show a prompt on a screen nobody may watch.
        fn refuse(&self, prompt: &OwnedObjectPath) -> Result<()> {
            let _ = self.call::<_, ()>(
                prompt.as_str(),
                "org.freedesktop.Secret.Prompt",
                "Dismiss",
                &(),
            );
            bail!("The keyring wants a prompt. Unlock it, then try again.")
        }
        fn save(
            &self,
            collection: &OwnedObjectPath,
            label: &str,
            attributes: HashMap<&str, &str>,
            secret: &str,
            replace: bool,
        ) -> Result<()> {
            let properties: HashMap<&str, Value> = HashMap::from([
                ("org.freedesktop.Secret.Item.Label", Value::from(label)),
                (
                    "org.freedesktop.Secret.Item.Attributes",
                    Value::from(attributes),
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
                    replace,
                ),
            )?;
            if item.as_str() == "/" {
                return self.refuse(&prompt);
            }
            Ok(())
        }
    }
    impl Store for Service {
        fn name(&self) -> &'static str {
            "secret-service"
        }
        fn read(&self, entry: &Entry) -> Result<Option<Zeroizing<String>>> {
            self.lookup(attributes(entry))
        }
        fn create(&self, entry: &Entry, secret: &str) -> Result<()> {
            let collection = self.default_collection()?;
            if self.read(entry)?.is_some() {
                bail!(EXISTS)
            }
            let label = format!("Browser Relay: {}", key(entry));
            self.save(&collection, &label, attributes(entry), secret, false)
        }
        fn read_backend(&self, backend: &Backend) -> Result<Option<Zeroizing<String>>> {
            self.lookup(backend_attributes(backend))
        }
        fn put_backend(&self, backend: &Backend, secret: &str) -> Result<()> {
            let collection = self.default_collection()?;
            let label = format!("Browser Relay backend: {}", backend.name);
            self.save(
                &collection,
                &label,
                backend_attributes(backend),
                secret,
                true,
            )
        }
        fn delete_backend(&self, backend: &Backend) -> Result<()> {
            for item in self.search(backend_attributes(backend))? {
                let prompt: OwnedObjectPath =
                    self.call(item.as_str(), "org.freedesktop.Secret.Item", "Delete", &())?;
                if prompt.as_str() != "/" {
                    self.refuse(&prompt)?;
                }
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

/// Later requests use only this store. A keyring is recorded before its
/// first item, so an interrupted save never leaves an item unrecorded; the
/// sealed file records itself by existing.
fn record(dir: &Path, store: &dyn Store) -> Result<()> {
    if !mocked() && !dir.join(CHOICE).exists() {
        durable_write(dir, CHOICE, store.name().as_bytes())?;
    }
    Ok(())
}

fn create(dir: &Path, store: &dyn Store, entry: &Entry, secret: &str) -> Result<V> {
    if store.name() == "secret-service" {
        record(dir, store)?;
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
    record(dir, store)?;
    Ok(json!({"stored":store.name()}))
}

fn put(dir: &Path, store: &dyn Store, backend: &Backend, secret: &str) -> Result<V> {
    if store.name() == "secret-service" {
        record(dir, store)?;
    }
    store.put_backend(backend, secret)?;
    match store.read_backend(backend)? {
        Some(saved) if *saved == secret => {}
        _ => bail!("The password store did not keep the secret"),
    }
    record(dir, store)?;
    Ok(json!({"stored":store.name()}))
}

fn handle_backend(dir: &Path, store: &dyn Store, identity: &str, request: &V) -> V {
    let name = request["backend"].as_str().unwrap_or("");
    let named =
        (1..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b == b'-');
    if !named || request.get("origin").is_some() || request.get("account").is_some() {
        return json!({"error":"Invalid backend entry"});
    }
    let backend = Backend { identity, name };
    let outcome = match request["op"].as_str() {
        Some("read") => store.read_backend(&backend).map(|found| match found {
            Some(secret) => json!({"secret":&*secret}),
            None => json!({"missing":true}),
        }),
        Some("put") => match request["secret"].as_str() {
            Some(secret)
                if (1..=2048).contains(&secret.len())
                    && secret.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                put(dir, store, &backend, secret)
            }
            _ => Ok(json!({"error":"Invalid backend secret"})),
        },
        Some("delete") => store
            .delete_backend(&backend)
            .map(|()| json!({"deleted":true})),
        _ => Ok(json!({"error":"Unknown password store operation"})),
    };
    outcome.unwrap_or_else(|e| json!({"error":e.to_string()}))
}

/// Answers one request. The caller holds the session's lock.
pub fn handle(dir: &Path, store: &dyn Store, identity: &str, request: &V) -> V {
    if request.get("backend").is_some() {
        return handle_backend(dir, store, identity, request);
    }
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

/// The private key of one of the Identity's own passkeys (src/passkey.rs). Its
/// name has a dot, which `handle_backend` takes from nobody, so the browser's
/// driver cannot ask for it.
fn with_passkey<T>(
    dir: &Path,
    credential: &str,
    f: impl FnOnce(&dyn Store, &Backend) -> Result<T>,
) -> Result<T> {
    let identity = dir.file_name().and_then(|n| n.to_str());
    let identity = identity.context("Invalid session directory")?;
    let name = format!("passkey.{credential}");
    let _held = lock(dir)?;
    f(
        &*store(dir)?,
        &Backend {
            identity,
            name: &name,
        },
    )
}
pub fn passkey(dir: &Path, credential: &str) -> Result<Option<Zeroizing<String>>> {
    with_passkey(dir, credential, |store, name| store.read_backend(name))
}
pub fn keep_passkey(dir: &Path, credential: &str, key: &str) -> Result<()> {
    with_passkey(dir, credential, |store, name| {
        put(dir, store, name, key).map(|_| ())
    })
}
pub fn forget_passkey(dir: &Path, credential: &str) -> Result<()> {
    with_passkey(dir, credential, |store, name| store.delete_backend(name))
}

/// Reads one request of at most 4 KiB, or 8 KiB to put a backend secret.
fn request(input: impl Read) -> Result<V> {
    let mut text = Zeroizing::new(String::new());
    input.take(8193).read_to_string(&mut text)?;
    let request: V = serde_json::from_str(&text).context("Invalid request")?;
    if text.len() > if request["op"] == "put" { 8192 } else { 4096 } {
        bail!("Invalid request")
    }
    Ok(request)
}

/// `browser-relay-core --password-store SESSION_DIR`
pub fn main(dir: &Path) -> Result<()> {
    let identity = dir
        .file_name()
        .and_then(|n| n.to_str())
        .context("Invalid session directory")?
        .to_owned();
    let request = request(std::io::stdin())?;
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
        fn read_backend(&self, _: &Backend) -> Result<Option<Zeroizing<String>>> {
            Ok(None)
        }
        fn put_backend(&self, _: &Backend, _: &str) -> Result<()> {
            Ok(())
        }
        fn delete_backend(&self, _: &Backend) -> Result<()> {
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
        let put = json!({"op":"put","backend":"url","secret":"wss://x.test"});
        assert_eq!(
            handle(&dir, &Forgetful, "demo", &put),
            json!({"error":"The password store did not keep the secret"})
        );
        assert!(!dir.join(CHOICE).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    /// What a page at any origin could ask for, against backend secrets kept in
    /// the same store, and the other way round.
    fn keeps_backend_secrets_apart(dir: &Path, store: &dyn Store, id: &str) {
        let run = |v: V| handle(dir, store, id, &v);
        let url = "wss://browser.test/?token=backend-secret";
        let read = || run(json!({"op":"read","backend":"url"}));
        assert_eq!(read(), json!({"missing":true}));
        let put = |secret: &str| run(json!({"op":"put","backend":"url","secret":secret}));
        assert_eq!(put("wss://old.test"), json!({"stored":store.name()}));
        assert_eq!(put(url), json!({"stored":store.name()}));
        assert_eq!(read(), json!({"secret":url}));
        assert_eq!(
            run(json!({"op":"read","backend":"key"})),
            json!({"missing":true})
        );
        // A hosts file can give a page any of these origins.
        for origin in [
            "https://backend.relay.invalid",
            "https://backend",
            "https://url",
        ] {
            for account in ["url", "backend url", "backend"] {
                let page = |op: &str| json!({"op":op,"origin":origin,"account":account});
                assert_eq!(run(page("read")), json!({"missing":true}), "{origin}");
                // Passwords cannot be replaced or deleted.
                for op in ["put", "delete"] {
                    let mut v = page(op);
                    v["secret"] = json!("Correct-Horse-9-Battery");
                    assert_eq!(run(v), json!({"error":"Unknown password store operation"}));
                }
                // Naming both is refused, whichever is meant.
                let mut both = page("read");
                both["backend"] = json!("url");
                assert_eq!(run(both), json!({"error":"Invalid backend entry"}));
            }
        }
        let page = json!({"origin":"https://backend.relay.invalid","account":"url"});
        let mut create = page.clone();
        create["op"] = json!("create");
        create["secret"] = json!("Correct-Horse-9-Battery");
        assert_eq!(run(create), json!({"stored":store.name()}));
        assert_eq!(read(), json!({"secret":url}));
        for _ in 0..2 {
            assert_eq!(
                run(json!({"op":"delete","backend":"url"})),
                json!({"deleted":true})
            );
            assert_eq!(read(), json!({"missing":true}));
        }
        let mut again = page;
        again["op"] = json!("read");
        assert_eq!(run(again), json!({"secret":"Correct-Horse-9-Battery"}));
    }
    #[test]
    fn no_page_reaches_a_backend_secret() -> Result<()> {
        let dir = temp();
        keeps_backend_secrets_apart(&dir, &sealed(&dir), "demo");
        fs::remove_dir_all(dir)?;
        Ok(())
    }

    #[test]
    fn checks_backend_secrets_and_request_sizes() -> Result<()> {
        let dir = temp();
        let store = sealed(&dir);
        let put = |name: &str, secret: &str| {
            handle(
                &dir,
                &store,
                "demo",
                &json!({"op":"put","backend":name,"secret":secret}),
            )
        };
        for (name, secret) in [
            ("url", ""),
            ("url", "two words"),
            ("url", "line\nbreak"),
            ("url", &"x".repeat(2049)),
            ("", "x"),
            ("UPPER", "x"),
            ("a b", "x"),
        ] {
            assert!(put(name, secret)["error"].is_string(), "{name:?}");
        }
        assert!(!dir.join(FILE).exists());
        let long = "x".repeat(2048);
        assert_eq!(put("url", &long), json!({"stored":"credential"}));
        assert!(!fs::read_to_string(dir.join(FILE))?.contains("xxxx"));
        // Only a put may be longer than a password request.
        let sized = |op: &str, n: usize| {
            let v = json!({"op":op,"pad":"x".repeat(n)}).to_string();
            super::request(v.as_bytes()).is_ok()
        };
        assert!(sized("read", 4000) && !sized("read", 4096) && !sized("create", 4096));
        assert!(sized("put", 8000) && !sized("put", 8192));
        fs::remove_dir_all(dir)?;
        Ok(())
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
        let id = format!("ci-{}", uuid::Uuid::new_v4());
        keeps_backend_secrets_apart(&dir, &store, &id);
        fs::remove_dir_all(dir)?;
        Ok(())
    }
}
