//! Login sync on this host (SEAM C2, PLAN R5): takes logins from paired
//! devices, keeps them, moves them into the browser and deletes them when they
//! should go. src/logins.rs holds what is true; this saves it, asks the browser
//! driver to make it so and speaks to devices, the person's CLI and latch.
//!
//! The actor (src/main.rs) owns the browser. A move first asks it to keep
//! agents out (`Order::Hold`), and `blocked` keeps them out while a login that
//! must go is still in the browser, across a restart too.
use crate::{
    grants, handshake, host,
    latch::{self, Latch},
    logins::{Before, Copy, From, Logins, Now, Todo, named},
    now_ms, policy,
    vault::{self, Sealing, Values, Vault, jar_aad},
};
use anyhow::{Context, Result, bail};
use ed25519_dalek::SigningKey;
use latch_seam::{
    GENERATION, MAX_MESSAGE_BYTES,
    decode::{b64url_decode, b64url_encode, decode_bytes, decode_value},
    meaning::{check_jar_contents, check_recipe},
    pairing,
    sign::{key_id, open_envelope, public_key, sign_envelope},
    types::{
        Capability, Envelope, ErrorTag, JarContents, PayloadType, SiteRecipe, SyncFrame,
        SyncOutcome,
    },
    validate::Target,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream, unix::OwnedReadHalf, unix::OwnedWriteHalf},
    sync::{Notify, OwnedMutexGuard, mpsc::UnboundedSender, oneshot},
    time::{Instant, sleep, timeout},
};
use zeroize::Zeroizing;

const FILE: &str = "sync.json";
/// Set for every session at once, by `browser-relay sync off --all` or `lock`.
const ACCOUNT: &str = "sync-off.json";
/// Where devices reach this session, through the viewer (view.ts), and where
/// its person does.
pub const DEVICES: &str = "sync.sock";
pub const PERSON: &str = "syncctl.sock";
/// The folder of site recipes, set by relay.ts.
const RECIPES: &str = "BROWSER_RELAY_RECIPES";
/// How long a pairing code can be used. It works once.
const CODE_MS: u64 = 5 * 60 * 1000;
/// How long an agent's action may finish before a login is moved.
pub const PATIENCE: Duration = Duration::from_secs(10);
/// How the driver's own refusal starts, and nothing else does.
const COULD_NOT: &str = "The browser could not: ";
/// The driver's longest answer: it may load a site's page to make a database.
const DRIVER: Duration = Duration::from_secs(60);
const RETRY: Duration = Duration::from_secs(5);
/// How long a browser may take to write a change to disk. Chrome writes
/// cookies within 30 seconds.
const WRITES: Duration = Duration::from_secs(60);
/// How often the browser may fail to take back what it had.
const TRIES: u32 = 5;
/// How long a connection may take to show it is a paired device's, and one of
/// those may say nothing.
const UNKNOWN: Duration = Duration::from_secs(10);
const SILENT: Duration = Duration::from_secs(300);

pub const PURGING: &str = "a login is still being deleted from this browser. Try again in a moment";

/// What this asks of the actor.
pub enum Order {
    /// Keep agents out until `Free`. `true` once the browser is at rest.
    /// `must` goes ahead of an action that will not finish and of a person.
    Hold {
        must: bool,
        ready: oneshot::Sender<bool>,
    },
    /// One line for the driver, which holds a login's values.
    Ask {
        ask: V,
        told: oneshot::Sender<V>,
    },
    Free,
    /// A line for latch, if it is there.
    Latch(V),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Disk {
    version: u64,
    /// Who grants membership: latch's key ID, or nothing for this host.
    provider: String,
    /// The key ID of this host's own that latch granted them under. Empty
    /// where that is not known, which counts as another key.
    #[serde(default)]
    host: String,
    sealing: Option<Sealing>,
    /// The recipe each site's logins were last moved with, so a login can
    /// still be deleted once its recipe is gone.
    used: BTreeMap<String, V>,
    logins: Logins,
}

struct Invite {
    id: String,
    w0: Zeroizing<[u8; 32]>,
    record: pairing::Point,
    label: String,
    after: Option<String>,
    until: u64,
    done: oneshot::Sender<Result<String, &'static str>>,
}

struct Inner {
    disk: Disk,
    vault: Option<Arc<Vault>>,
    invite: Option<Invite>,
    /// Why the last import of a site did not last, for its person.
    notes: BTreeMap<String, &'static str>,
    /// Why logins cannot be kept now.
    problem: Option<String>,
    asks: u64,
    moving: bool,
    /// The key to stored logins is not in the password store any more. One
    /// that only cannot be read now may open later.
    keyless: bool,
    /// How often the browser failed to take back what it had, by site.
    failed: BTreeMap<String, u32>,
    /// When this browser's login for a site last changed.
    changed: BTreeMap<String, Instant>,
}

pub struct Sync {
    dir: PathBuf,
    /// This host's key, made when a device first needs it.
    host: std::sync::OnceLock<SigningKey>,
    recipes: BTreeMap<String, Vec<SiteRecipe>>,
    latch: Option<Arc<Latch>>,
    /// The driver can move logins: it is Relay's own, on this machine.
    able: bool,
    inner: Mutex<Inner>,
    /// Held by whatever moves a login or deletes a sealed file.
    turn: Arc<tokio::sync::Mutex<()>>,
    wake: Notify,
    orders: UnboundedSender<Order>,
}

/// Agents stay out until this is dropped.
struct Held(UnboundedSender<Order>);
impl Drop for Held {
    fn drop(&mut self) {
        let _ = self.0.send(Order::Free);
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Signed {
    In,
    Out,
    Unknown,
}

fn read(dir: &Path) -> Result<Option<Disk>> {
    match fs::read(dir.join(FILE)) {
        Ok(bytes) => {
            let disk: Disk =
                serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("{FILE} is damaged"))?;
            if disk.version != 1 {
                bail!("{FILE} was written by a newer Browser Relay")
            }
            Ok(Some(disk))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn write(dir: &Path, disk: &Disk) -> Result<()> {
    grants::durable_write(dir, FILE, &serde_json::to_vec_pretty(disk)?)
}

impl Default for Disk {
    fn default() -> Self {
        Self {
            version: 1,
            provider: String::new(),
            host: String::new(),
            sealing: None,
            used: BTreeMap::new(),
            logins: Logins::default(),
        }
    }
}

/// Whether something above this session's own switch turns sync off, and
/// whether that is a lock. A file that cannot be read locks.
fn above(dir: &Path) -> Option<bool> {
    if matches!(
        host::enforced(dir),
        Some(Ok(policy::Level::Strict) | Err(_))
    ) {
        return Some(true);
    }
    let account = dir.parent()?;
    match fs::read(account.join(ACCOUNT)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Ok(bytes) => {
            Some(serde_json::from_slice::<V>(&bytes).map_or(true, |v| v["locked"] != json!(false)))
        }
        Err(_) => Some(true),
    }
}

fn recipes(dir: Option<PathBuf>) -> Result<BTreeMap<String, Vec<SiteRecipe>>> {
    let mut all: BTreeMap<String, Vec<SiteRecipe>> = BTreeMap::new();
    let Some(dir) = dir else { return Ok(all) };
    let entries = match fs::read_dir(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(all),
        other => other?,
    };
    for entry in entries {
        let path = entry?.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let recipe: SiteRecipe = decode_bytes(Target::SiteRecipe, &fs::read(&path)?)
            .and_then(|r| check_recipe(&r).map(|()| r))
            .map_err(|tag| anyhow::anyhow!("Site recipe {} is not valid: {tag}", path.display()))?;
        all.entry(recipe.site.to_string()).or_default().push(recipe);
    }
    for versions in all.values_mut() {
        versions.sort_by_key(|r| r.version.get());
        if versions.windows(2).any(|w| w[0].version == w[1].version) {
            bail!(
                "Two site recipes for {} have one version",
                *versions[0].site
            )
        }
    }
    Ok(all)
}

/// The short name of a paired device, in the same form as a viewer's.
pub fn short(kid: &str) -> String {
    let bytes = b64url_decode(kid).unwrap_or_default();
    bytes.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

/// Which keys `id` names: one short ID, or `all`.
fn chosen(logins: &Logins, id: &str) -> BTreeSet<String> {
    let live = logins.keys.iter().filter(|(_, k)| k.removed.is_none());
    live.filter(|(kid, _)| id == "all" || short(kid) == id)
        .map(|(kid, _)| kid.clone())
        .collect()
}

fn devices(logins: &Logins) -> V {
    let live = logins.keys.iter().filter(|(_, k)| k.removed.is_none());
    live.map(|(kid, k)| {
        json!({"id": short(kid), "key": kid, "label": k.label, "paired": k.paired,
            "member": k.granted})
    })
    .collect()
}

/// Those removed here. latch may still allow one, and then wants its full key.
fn removed(logins: &Logins) -> V {
    let gone = logins.keys.iter().filter_map(|(kid, k)| {
        let at = k.removed?;
        Some(json!({"id": short(kid), "key": kid, "label": k.label, "removed": at}))
    });
    gone.collect()
}

/// What a removal, switch or deletion does to the state alone, for a session
/// that runs and one that does not.
fn change(disk: &mut Disk, dir: &Path, request: &V) -> Result<V> {
    let logins = &mut disk.logins;
    Ok(match request["op"].as_str() {
        Some("remove") => {
            let ids = chosen(logins, request["id"].as_str().unwrap_or(""));
            let gone: Vec<V> = ids
                .iter()
                .map(|kid| json!({"id": short(kid), "label": logins.keys[kid].label}))
                .collect();
            logins.remove(&ids, now_ms());
            json!({"removed": gone})
        }
        Some("switch") => {
            let on = request["on"] == true;
            if on && let Some(locked) = above(dir) {
                bail!(if locked {
                    "Login sync is locked off on this host"
                } else {
                    "Login sync is off for every session on this host. Run browser-relay sync on --all first"
                })
            }
            logins.switch(on);
            json!({"on": on, "stored": logins.sites.values().filter(|s| s.jar.is_some()).count()})
        }
        Some("forget") => {
            logins.drop_jars();
            json!({"forgot": true})
        }
        Some("delete") => {
            let site = request["site"].as_str().unwrap_or("");
            if !logins.sites.contains_key(site) {
                bail!("No login is synced for that site")
            }
            if logins.sites[site].checking.is_some() {
                bail!("A login for that site is being moved in. Try again in a moment")
            }
            logins.delete(site);
            json!({"deleted": site})
        }
        _ => bail!("Unknown sync operation"),
    })
}

impl Sync {
    pub fn open(
        dir: &Path,
        latch: Option<Arc<Latch>>,
        able: bool,
        orders: UnboundedSender<Order>,
    ) -> Result<Arc<Self>> {
        let folder = std::env::var_os(RECIPES).map(PathBuf::from);
        Self::open_with(dir, latch, able, orders, folder)
    }

    fn open_with(
        dir: &Path,
        latch: Option<Arc<Latch>>,
        able: bool,
        orders: UnboundedSender<Order>,
        folder: Option<PathBuf>,
    ) -> Result<Arc<Self>> {
        let disk = read(dir)?;
        let fresh = disk.is_none();
        let mut disk = disk.unwrap_or_default();
        let provider = latch.as_ref().map(|l| l.kid()).unwrap_or_default();
        let host = latch.as_ref().map(|l| l.host_kid()).unwrap_or_default();
        if (&disk.provider, &disk.host) != (&provider, &host) {
            // Another provider's grants say nothing here (SEAM C1), nor do
            // latch's to a key this host had before: it lists no device for
            // that one any more, so it has to be asked about each again. With
            // latch gone, nobody can say whom it removed while this was off,
            // so each device pairs again.
            for key in disk.logins.keys.values_mut() {
                key.granted = false;
            }
            disk.provider = provider;
            disk.host = host;
        }
        disk.logins.reopen();
        if above(dir) == Some(true) && disk.logins.on {
            // What locks it off may end one day. Only a person turns it on.
            disk.logins.switch(false);
        }
        if !fresh {
            write(dir, &disk)?;
        }
        let sync = Arc::new(Self {
            host: Default::default(),
            recipes: recipes(folder)?,
            dir: dir.into(),
            latch,
            able,
            inner: Mutex::new(Inner {
                disk,
                vault: None,
                invite: None,
                notes: BTreeMap::new(),
                problem: None,
                asks: 0,
                moving: false,
                keyless: false,
                failed: BTreeMap::new(),
                changed: BTreeMap::new(),
            }),
            turn: Arc::default(),
            wake: Notify::new(),
            orders,
        });
        sync.wants();
        Ok(sync)
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        // Nothing panics while it holds the lock.
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the state, on disk before anyone hears of it.
    fn change<R>(&self, f: impl FnOnce(&mut Disk) -> R) -> Result<R> {
        let mut inner = self.inner();
        let mut disk = inner.disk.clone();
        let out = f(&mut disk);
        write(&self.dir, &disk)?;
        inner.disk = disk;
        drop(inner);
        self.wake.notify_one();
        Ok(out)
    }

    /// Why no agent may act now, if so.
    pub fn blocked(&self) -> Option<&'static str> {
        // What is owed is in the browser of this host, which is not this one.
        if !self.able {
            return None;
        }
        let inner = self.inner();
        let owed = inner.disk.logins.sites.values().any(|s| s.todo.is_some());
        owed.then_some(PURGING)
    }

    /// Nothing is being moved, so the service may stop.
    pub fn idle(&self) -> bool {
        let inner = self.inner();
        !inner.moving && inner.invite.is_none()
    }

    /// `on`, `off` or `locked`, as status and doctor say it.
    pub fn switch(&self) -> &'static str {
        match above(&self.dir) {
            Some(true) => "locked",
            Some(false) => "off",
            None if self.inner().disk.logins.on => "on",
            None => "off",
        }
    }

    fn host(&self) -> Result<&SigningKey> {
        if self.host.get().is_none() {
            let _ = self.host.set(vault::host_key(&self.dir)?);
        }
        self.host.get().context("No host key")
    }

    fn on(&self) -> bool {
        self.switch() == "on"
    }

    /// Whether this host could admit an agent now (SEAM C5), so it may take a
    /// login too.
    fn current(&self) -> bool {
        self.able
            && match &self.latch {
                Some(latch) => latch.blocked(handshake::uptime_ms()).is_none(),
                None => latch::setting(&self.dir).is_none(),
            }
    }

    // latch.

    /// Tells the channel which keys latch has yet to decide about.
    fn wants(&self) {
        let Some(latch) = &self.latch else { return };
        let inner = self.inner();
        let keys = inner.disk.logins.keys.iter();
        let asks = keys
            .filter(|(_, k)| !k.granted && k.removed.is_none())
            .map(|(id, k)| (id.clone(), (k.key.clone(), k.label.clone())))
            .collect();
        for frame in latch.wants(asks) {
            let _ = self.orders.send(Order::Latch(frame));
        }
    }

    /// latch let this device in.
    pub fn granted(&self, kid: &str) {
        if let Err(e) = self.change(|d| d.logins.grant(kid)) {
            eprintln!("Browser Relay: could not save a device's grant: {e}");
        }
        self.wants();
    }

    /// latch removed these keys. Failing to save it is an error: the host
    /// must not go on as if they were members.
    pub fn removed(&self, kids: &BTreeSet<String>) -> Result<()> {
        let known = |i: &Inner| {
            kids.iter().any(|k| {
                i.disk
                    .logins
                    .keys
                    .get(k)
                    .is_some_and(|k| k.removed.is_none())
            })
        };
        if known(&self.inner()) {
            self.change(|d| d.logins.remove(kids, now_ms()))?;
            self.wants();
        }
        Ok(())
    }

    // The browser.

    async fn hold(&self, must: bool) -> Option<Held> {
        let (ready, answer) = oneshot::channel();
        self.orders.send(Order::Hold { must, ready }).ok()?;
        // Made first, so a wait that is dropped frees the browser too.
        let held = Held(self.orders.clone());
        answer.await.unwrap_or(false).then_some(held)
    }

    async fn ask(&self, op: &str, recipe: &SiteRecipe, items: Option<&Values>) -> Result<V> {
        if !self.able {
            bail!("This session's browser cannot take synced logins")
        }
        let id = {
            let mut inner = self.inner();
            inner.asks += 1;
            inner.asks
        };
        let mut ask = json!({"id": id, "op": op, "recipe": recipe});
        if let Some(items) = items {
            ask["items"] = serde_json::from_slice(items.bytes())
                .map_err(|_| anyhow::anyhow!("A stored login is damaged"))?;
        }
        let (told, answer) = oneshot::channel();
        let _ = self.orders.send(Order::Ask { ask, told });
        let answer = timeout(DRIVER, answer).await;
        if op == "load" {
            let site = recipe.site.to_string();
            self.inner().changed.insert(site, Instant::now());
        }
        let answer = answer.context("The browser did not answer")??;
        if let Some(code) = answer["error"].as_str() {
            bail!("{COULD_NOT}{code}")
        }
        Ok(answer)
    }

    /// Whether the browser has yet to do something about this site.
    fn owes(&self, site: &str) -> bool {
        let inner = self.inner();
        let site = inner.disk.logins.sites.get(site);
        site.is_some_and(|s| s.todo.is_some())
    }

    async fn check(&self, recipe: &SiteRecipe) -> Signed {
        match self.ask("check", recipe, None).await {
            Ok(v) if v["state"] == "in" => Signed::In,
            Ok(v) if v["state"] == "out" => Signed::Out,
            _ => Signed::Unknown,
        }
    }

    /// Signed out, asked twice: a site may refuse once and mean nothing by it.
    async fn is_out(&self, recipe: &SiteRecipe) -> bool {
        if self.check(recipe).await != Signed::Out {
            return false;
        }
        sleep(Duration::from_millis(500)).await;
        self.check(recipe).await == Signed::Out
    }

    fn recipe(&self, site: &str, version: u64) -> Option<SiteRecipe> {
        let versions = self.recipes.get(site)?;
        versions
            .iter()
            .find(|r| r.version.get() == version)
            .cloned()
    }

    /// Every recipe that may have put something in the browser.
    fn all_recipes(&self, site: &str) -> Vec<SiteRecipe> {
        let mut all = self.recipes.get(site).cloned().unwrap_or_default();
        let used = self.inner().disk.used.get(site).cloned();
        if let Some(used) = used.and_then(|v| serde_json::from_value::<SiteRecipe>(v).ok())
            && !all.contains(&used)
        {
            all.push(used);
        }
        all
    }

    /// Makes the browser do what the state says it owes, then deletes every
    /// sealed file nothing names. True if something is still owed.
    async fn settle(&self, _: &OwnedMutexGuard<()>, held: Option<&Held>) -> bool {
        let owed = self.inner().disk.logins.todo();
        let mut left = false;
        if !owed.is_empty() && self.able {
            let _held = match held {
                Some(_) => None,
                None => match self.hold(true).await {
                    Some(held) => Some(held),
                    None => return true,
                },
            };
            for (site, todo) in owed {
                if let Err(e) = self.settle_one(&site, &todo).await {
                    eprintln!("Browser Relay: could not finish deleting a login for {site}: {e}");
                    left = true;
                }
            }
        }
        let inner = self.inner();
        // One that came meanwhile woke the worker.
        if let Err(e) = vault::sweep(&self.dir, &inner.disk.logins.files()) {
            eprintln!("Browser Relay: could not delete a stored login: {e}");
            left = true;
        }
        left
    }

    async fn settle_one(&self, site: &str, todo: &Todo) -> Result<()> {
        if let Todo::Restore(before) = todo {
            // This is the only copy of what was there, so it is given up only
            // when it can never come back.
            let vault = {
                let inner = self.inner();
                if inner.vault.is_none() && !inner.keyless {
                    bail!("its key cannot be read now")
                }
                inner.vault.clone()
            };
            let kept = || {
                let version = before.version;
                let recipe = self
                    .all_recipes(site)
                    .into_iter()
                    .find(|r| r.version.get() == version);
                let file = before.file.as_deref().context("No file")?;
                let items = vault.context("No key")?.load(site, file)?;
                Ok::<_, anyhow::Error>((recipe.context("No recipe")?, items))
            };
            match kept() {
                Ok((recipe, items)) => {
                    if let Err(e) = self.ask("load", &recipe, Some(&items)).await {
                        // One that has not answered may have changed nothing.
                        if !e.to_string().starts_with(COULD_NOT) {
                            return Err(e);
                        }
                        let mut inner = self.inner();
                        let failed = inner.failed.entry(site.into()).or_default();
                        *failed += 1;
                        if *failed < TRIES {
                            return Err(e);
                        }
                        eprintln!("Browser Relay: could not put back the login for {site}: {e}");
                    } else if !self.is_out(&recipe).await {
                        self.inner().failed.remove(site);
                        return self.change(|d| d.logins.done(site, todo));
                    }
                    // The site has ended it since, so nobody is signed in.
                }
                Err(e) => {
                    eprintln!("Browser Relay: could not put back the login for {site}: {e}");
                }
            }
            self.inner().failed.remove(site);
            self.change(|d| d.logins.abandon(site, todo))?;
            // Unless a removal changed it first, this is what is owed now.
            if self
                .inner()
                .disk
                .logins
                .sites
                .get(site)
                .and_then(|s| s.todo.clone())
                != Some(Todo::Clear)
            {
                return Ok(());
            }
        }
        let recipes = self.all_recipes(site);
        if recipes.is_empty() {
            bail!("its recipe is missing")
        }
        let nothing = Values::new(NOTHING.into());
        for recipe in recipes {
            self.ask("load", &recipe, Some(&nothing)).await?;
        }
        self.change(|d| d.logins.done(site, &Todo::Clear))
    }

    /// Settles what is owed whenever something changes, and at the start puts
    /// stored logins back where the browser lost them.
    pub async fn run(self: Arc<Self>) {
        let mut restored = false;
        loop {
            self.unlock_vault().await;
            let turn = self.turn.clone().lock_owned().await;
            let left = self.settle(&turn, None).await;
            drop(turn);
            if !left && !restored && self.inner().vault.is_some() {
                restored = true;
                self.restore().await;
            }
            let locked = {
                let inner = self.inner();
                inner.vault.is_none() && inner.disk.sealing.is_some()
            };
            let retry = (left || locked).then_some(RETRY);
            match self.written().into_iter().chain(retry).min() {
                Some(wait) => {
                    let _ = timeout(wait, self.wake.notified()).await;
                }
                None => self.wake.notified().await,
            }
        }
    }

    /// Notes which changes the browser has had the time to write to disk, and
    /// says how long the next one needs.
    fn written(&self) -> Option<Duration> {
        let waits: BTreeMap<String, Duration> = {
            let inner = self.inner();
            let sites = inner.disk.logins.sites.iter();
            sites
                .filter(|(_, s)| s.unwritten)
                .map(|(name, _)| {
                    let since = inner.changed.get(name).map(Instant::elapsed);
                    (
                        name.clone(),
                        WRITES.saturating_sub(since.unwrap_or_default()),
                    )
                })
                .collect()
        };
        let due = |site: &str| waits.get(site).is_some_and(Duration::is_zero);
        if waits.keys().any(|site| due(site))
            && let Err(e) = self.change(|d| d.logins.written(due))
        {
            eprintln!("Browser Relay: could not save the state of login sync: {e}");
            return Some(RETRY);
        }
        waits.into_values().filter(|w| !w.is_zero()).min()
    }

    /// The browser closed by itself, which writes everything.
    pub fn closed(&self) -> Result<()> {
        if self.inner().disk.logins.sites.values().any(|s| s.unwritten) {
            self.change(|d| d.logins.written(|_| true))?;
        }
        Ok(())
    }

    /// Turns the switch off where something locks it: what locks it may end
    /// one day, and only a person turns sync on.
    pub fn locks(&self) -> Result<()> {
        if self.inner().disk.logins.on && above(&self.dir) == Some(true) {
            self.change(|d| d.logins.switch(false))?;
        }
        Ok(())
    }

    /// Opens the key to stored logins, once a device has paired.
    async fn unlock_vault(&self) {
        if self.inner().vault.is_some() || self.inner().disk.sealing.is_none() {
            return;
        }
        let opened = Vault::open(&self.dir, false).await;
        let keyless = matches!(opened, Ok(None));
        let (vault, problem) = match opened {
            Ok(Some(vault)) => (Some(Arc::new(vault)), None),
            Ok(None) => (None, Some("The key to its synced logins is gone from this host's password store. Pair a device again".into())),
            Err(e) => (None, Some(e.to_string())),
        };
        let mut inner = self.inner();
        if problem.is_some() && problem != inner.problem {
            eprintln!(
                "Browser Relay: synced logins cannot be opened: {}",
                problem.as_deref().unwrap_or("")
            );
        }
        inner.vault = vault;
        inner.problem = problem;
        inner.keyless = keyless;
    }

    /// Loads each stored login the browser has lost (SEAM C4). Never over one
    /// that works, and only while sync is on.
    pub async fn restore(self: &Arc<Self>) {
        let stored: Vec<(String, Copy)> = {
            let inner = self.inner();
            let sites = inner.disk.logins.sites.iter();
            sites
                .filter_map(|(name, s)| Some((name.clone(), s.jar.clone()?)))
                .collect()
        };
        for (site, jar) in stored {
            if let Err(e) = self.restore_one(&site, &jar).await {
                eprintln!("Browser Relay: did not load the stored login for {site}: {e}");
            }
        }
    }

    /// A person takes the browser, and may sign in by hand. Where the login a
    /// device sent has ended, the next one is not that device's.
    pub async fn person_in(self: &Arc<Self>) {
        let theirs: Vec<String> = {
            let inner = self.inner();
            let sites = inner.disk.logins.sites.iter();
            sites
                .filter(|(_, s)| {
                    let owed = matches!(s.todo, Some(Todo::Restore(_)));
                    s.checking.is_none() && (s.browser.is_some() || owed)
                })
                .map(|(name, _)| name.clone())
                .collect()
        };
        for site in theirs {
            let _turn = self.turn.clone().lock_owned().await;
            let Some(recipe) = self.all_recipes(&site).pop() else {
                continue;
            };
            if self.is_out(&recipe).await
                && let Err(e) = self.change(|d| d.logins.lost(&site))
            {
                eprintln!("Browser Relay: could not save the state of login sync: {e}");
            }
        }
    }

    async fn restore_one(self: &Arc<Self>, site: &str, jar: &Copy) -> Result<()> {
        if !self.on() {
            return Ok(());
        }
        let turn = self.turn.clone().lock_owned().await;
        self.settle(&turn, None).await;
        let Some(recipe) = self.recipe(site, jar.version) else {
            return Ok(());
        };
        let Some(held) = self.hold(false).await else {
            return Ok(());
        };
        if self.check(&recipe).await != Signed::Out || self.owes(site) {
            return Ok(());
        }
        let vault = self
            .inner()
            .vault
            .clone()
            .context("Its key cannot be read")?;
        let items = vault.load(site, &jar.file)?;
        let begun = self.change(|d| {
            d.logins.lost(site);
            // It may have been deleted, or replaced, while this looked.
            let still = d
                .logins
                .sites
                .get(site)
                .is_some_and(|s| s.jar.as_ref() == Some(jar));
            if still {
                d.logins.begin(site, jar.clone(), signed_out(&recipe));
            }
            still
        })?;
        if begun {
            self.clone().finish(turn, held, recipe, items).await;
        }
        Ok(())
    }

    /// The second half of an import: writes it to the browser, checks it, and
    /// keeps it or puts back what was there.
    async fn finish(
        self: Arc<Self>,
        turn: OwnedMutexGuard<()>,
        held: Held,
        recipe: SiteRecipe,
        items: Values,
    ) {
        let site = recipe.site.to_string();
        self.inner().moving = true;
        let loaded = self.ask("load", &recipe, Some(&items)).await;
        let why = match &loaded {
            Err(e) => {
                eprintln!("Browser Relay: could not load the login for {site}: {e}");
                Some("The browser could not hold it")
            }
            Ok(_) => match self.check(&recipe).await {
                Signed::In => None,
                Signed::Out => Some("The site did not accept it. Sign in on this browser instead"),
                Signed::Unknown => Some("The site did not answer"),
            },
        };
        let on = self.on();
        let kept = self.change(|d| d.logins.end(&site, why.is_none() && on));
        match kept {
            Ok(true) => {
                eprintln!("Browser Relay: signed in to {site} with a synced login");
                self.inner().notes.remove(&site);
            }
            Ok(false) => {
                let why = why.unwrap_or("It was taken back");
                eprintln!("Browser Relay: a synced login for {site} was not kept: {why}");
                self.inner().notes.insert(site, why);
            }
            // The state on disk still says it is unfinished. A restart rolls
            // it back, and going on without one could let an agent use it.
            Err(e) => {
                eprintln!("Browser Relay: could not save a synced login: {e}");
                std::process::exit(1);
            }
        }
        self.settle(&turn, Some(&held)).await;
        self.inner().moving = false;
        drop(turn);
        // Settles again if that did not finish.
        self.wake.notify_one();
    }

    // Devices.

    fn state(&self, kid: &str) -> V {
        let switch = self.switch();
        let inner = self.inner();
        let logins = &inner.disk.logins;
        let key = &logins.keys[kid];
        let version = |site: &str| {
            let newest = self.recipes.get(site).and_then(|v| v.last());
            newest.map(|r| r.version.get()).or_else(|| {
                let used = inner.disk.used.get(site)?;
                used["version"].as_u64()
            })
        };
        let names: BTreeSet<&String> = logins.sites.keys().chain(self.recipes.keys()).collect();
        // One removed or not let in yet learns that, and nothing about the rest.
        let told = logins.member(kid);
        let sites: Vec<V> = names
            .into_iter()
            .filter(|_| told)
            .filter_map(|name| {
                let site = logins.sites.get(name).cloned().unwrap_or_default();
                Some(
                    json!({"site": name, "epoch": site.epoch, "selected": site.selected,
                    "recipe_version": version(name)?}),
                )
            })
            .take(crate::logins::SITES)
            .collect();
        let membership = if key.removed.is_some() {
            "removed"
        } else if key.granted {
            "member"
        } else {
            "pending"
        };
        json!({
            "state_seq": logins.state_seq,
            "sync": if switch == "on" {"on"} else {"off"},
            "locked": switch == "locked",
            "sealing_key": inner.disk.sealing.as_ref().map(|s| &s.public),
            "membership": membership,
            "last_seq": key.last_seq,
            "logouts": key.logouts,
            "sites": sites,
        })
    }

    fn judge(&self, kid: &str, frame: &SyncFrame, valid: bool) -> Option<SyncOutcome> {
        let on = self.on();
        let current = self.current();
        let inner = self.inner();
        let versions: Vec<u64> = named(frame)
            .and_then(|(site, ..)| self.recipes.get(site))
            .map(|v| v.iter().map(|r| r.version.get()).collect())
            .unwrap_or_default();
        let sealing = inner.disk.sealing.as_ref();
        inner.disk.logins.judge(
            kid,
            frame,
            &Now {
                on,
                // Without its key no login can be kept.
                current: current && inner.vault.is_some(),
                sealing_key: sealing.map_or("", |s| &s.public),
                versions: &versions,
                valid,
                ms: now_ms(),
            },
        )
    }

    /// One line from a device, and the answer to it. `live` says whether it was
    /// a paired device's that is not removed.
    async fn line(self: &Arc<Self>, line: &[u8], live: &mut bool) -> Option<V> {
        let answer = async {
            let m = decode_value(Target::SyncToHost, line)?;
            if m["type"] != "frame" {
                // It refused a reply. There is nothing to undo.
                return Ok(None);
            }
            let envelope: Envelope =
                serde_json::from_value(m["frame"].clone()).map_err(|_| ErrorTag::SchemaInvalid)?;
            let keys: Vec<_> = {
                let inner = self.inner();
                let keys = inner.disk.logins.keys.values();
                keys.filter_map(|k| public_key(&k.key).ok()).collect()
            };
            let payload = open_envelope(&envelope, &keys, PayloadType::Sync)?;
            let frame: SyncFrame = decode_bytes(Target::SyncFrame, &payload)?;
            let kid = envelope.kid.to_string();
            let mut reply = match &frame {
                SyncFrame::State { nonce } => json!({"type": "state", "nonce": nonce}),
                _ => {
                    let outcome = self.decide(&kid, &frame).await?;
                    let seq = named(&frame).map(|(_, seq, _)| seq);
                    json!({"type": "outcome", "seq": seq, "outcome": outcome})
                }
            };
            reply["key_id"] = json!(kid);
            reply["state"] = self.state(&kid);
            *live = reply["state"]["membership"] != "removed";
            let payload = reply.to_string();
            sign_envelope(
                self.saved(self.host())?,
                PayloadType::SyncReply,
                payload.as_bytes(),
            )
            .map(Some)
        };
        match answer.await {
            Ok(Some(reply)) => Some(json!({"type": "reply", "reply": reply})),
            Ok(None) => None,
            Err(tag) => Some(json!({"type": "error", "tag": tag})),
        }
    }

    /// Decides a frame at once, under one lock with what it does.
    fn take(&self, kid: &str, frame: &SyncFrame, valid: bool) -> Result<SyncOutcome, ErrorTag> {
        let outcome = self
            .judge(kid, frame, valid)
            .ok_or(ErrorTag::SchemaInvalid)?;
        // `import` only counts the frame here; `begin` starts it.
        self.saved(self.change(|d| d.logins.take(kid, frame, outcome)))?;
        Ok(outcome)
    }

    /// A state that cannot be saved is no state: the frame was not decided.
    fn saved<T>(&self, saved: Result<T>) -> Result<T, ErrorTag> {
        saved.map_err(|e| {
            eprintln!("Browser Relay: could not save the state of login sync: {e}");
            ErrorTag::ParseMalformed
        })
    }

    async fn decide(
        self: &Arc<Self>,
        kid: &str,
        frame: &SyncFrame,
    ) -> Result<SyncOutcome, ErrorTag> {
        let SyncFrame::Jar {
            site,
            epoch,
            logouts,
            recipe_version,
            exported_at_ms,
            sealed,
            ..
        } = frame
        else {
            return self.take(kid, frame, false);
        };
        if self.judge(kid, frame, false) != Some(SyncOutcome::Import) {
            return self.take(kid, frame, false);
        }
        let busy = |sync: &Self| {
            sync.saved(sync.change(|d| d.logins.take(kid, frame, SyncOutcome::Busy)))
                .map(|()| SyncOutcome::Busy)
        };
        // Another site's import, or a deletion, comes first.
        let Ok(turn) = timeout(PATIENCE, self.turn.clone().lock_owned()).await else {
            return busy(self);
        };
        if self.settle(&turn, None).await {
            return busy(self);
        }
        let Some(held) = self.hold(false).await else {
            return busy(self);
        };
        let version = recipe_version.get();
        let recipe = self
            .recipe(site, version)
            .ok_or(ErrorTag::MeaningNotInRecipe)?;
        let valid = match self.check(&recipe).await {
            Signed::In => true,
            Signed::Out => false,
            // Nobody can say whether this would replace a login that works.
            Signed::Unknown => return busy(self),
        };
        if self.judge(kid, frame, valid) != Some(SyncOutcome::Import) {
            return self.take(kid, frame, valid);
        }
        let (vault, sealing) = {
            let inner = self.inner();
            (inner.vault.clone(), inner.disk.sealing.clone())
        };
        let (Some(vault), Some(sealing)) = (vault, sealing) else {
            return busy(self);
        };
        let aad = jar_aad(kid, site, [epoch.0, version, logouts.0, exported_at_ms.0]);
        let items = vault
            .open_jar(&sealing, sealed.enc.as_str(), sealed.ct.as_str(), &aad)
            .ok_or(ErrorTag::AuthBadSignature)
            .and_then(|plain| contents(&plain, &recipe));
        let items = match items {
            Ok(items) => items,
            Err(tag) => {
                // It was decided, so its number is used up.
                self.take(kid, frame, valid)?;
                return Err(tag);
            }
        };
        let kept = async {
            let before = if valid {
                let was = self.ask("read", &recipe, None).await?;
                let was = Values::new(serde_json::to_vec(&was["items"])?);
                Before {
                    from: None,
                    file: Some(vault.save(site, &was)?),
                    version,
                }
            } else {
                signed_out(&recipe)
            };
            Ok::<_, anyhow::Error>((before, vault.save(site, &items)?))
        };
        let (mut before, file) = match kept.await {
            Ok(kept) => kept,
            Err(e) => {
                eprintln!("Browser Relay: could not keep what {} held: {e}", **site);
                return busy(self);
            }
        };
        let jar = Copy {
            from: From {
                key: kid.into(),
                logouts: logouts.0,
            },
            file,
            version,
        };
        // A removal, logout or deletion may have come while this looked, of the
        // login that is there too. From here to `begin` nothing waits, so none
        // can come between.
        if self.owes(site) {
            return busy(self);
        }
        if self.judge(kid, frame, valid) != Some(SyncOutcome::Import) {
            return self.take(kid, frame, valid);
        }
        self.saved(self.change(|d| {
            d.logins.take(kid, frame, SyncOutcome::Import);
            let now = d.logins.sites.get(&***site);
            // What the site no longer takes is not put back.
            before.from = now.and_then(|s| s.browser.clone()).filter(|_| valid);
            d.used.insert(site.to_string(), json!(recipe));
            d.logins.begin(site, jar, before);
        }))?;
        tokio::spawn(self.clone().finish(turn, held, recipe, items));
        Ok(SyncOutcome::Import)
    }

    // Pairing (SEAM C1): this side shows the code, so it is the verifier.

    async fn pair(&self, read: &mut Lines, write: &mut OwnedWriteHalf) -> Result<()> {
        let id = {
            let inner = self.inner();
            let live = inner.invite.as_ref().filter(|i| now_ms() < i.until);
            live.map(|i| i.id.clone())
        };
        let Some(id) = id else {
            say(write, &failed(ErrorTag::MeaningExpired)).await?;
            return Ok(());
        };
        let hello = caps(&["seam.pairing", "seam.sync"]);
        say(
            write,
            &json!({"type": "pair_hello", "generation": GENERATION,
                "tool": tool(), "capabilities": hello, "pairing_id": id}),
        )
        .await?;
        let share = timeout(Duration::from_secs(60), read.next()).await??;
        let Some(share) = share else { return Ok(()) };
        // One guess per code: whatever this is, the code is used up.
        let invite = {
            let mut inner = self.inner();
            let same = inner
                .invite
                .as_ref()
                .is_some_and(|i| i.id == id && now_ms() < i.until);
            if same { inner.invite.take() } else { None }
        };
        let Some(invite) = invite else {
            say(write, &failed(ErrorTag::MeaningExpired)).await?;
            return Ok(());
        };
        let outcome = self.paired(&invite, &hello, &share, read, write).await;
        let told = match &outcome {
            Ok(kid) => Ok(kid.clone()),
            Err(_) => Err("The device did not give the right code. Get a new one and try again"),
        };
        let _ = invite.done.send(told);
        if let Err(tag) = outcome {
            say(write, &failed(tag)).await?;
        }
        Ok(())
    }

    async fn paired(
        &self,
        invite: &Invite,
        hello: &[Capability],
        share: &[u8],
        read: &mut Lines,
        write: &mut OwnedWriteHalf,
    ) -> Result<String, ErrorTag> {
        let broken = |_| ErrorTag::ParseMalformed;
        let m = decode_value(Target::Pairing, share)?;
        if m["type"] != "pair_share" || m["pairing_id"] != invite.id.as_str() {
            return Err(ErrorTag::MeaningUnknownOperation);
        }
        if m["generation"] != GENERATION {
            return Err(ErrorTag::MeaningVersionMismatch);
        }
        let theirs: Vec<Capability> = serde_json::from_value(m["capabilities"].clone())
            .map_err(|_| ErrorTag::SchemaInvalid)?;
        if !theirs.iter().any(|c| c.as_str() == "seam.sync") {
            return Err(ErrorTag::MeaningNoCommonCapability);
        }
        let key = public_key(m["key"].as_str().unwrap_or(""))?;
        let share_p = pairing::share_from_wire(m["share"].as_str().unwrap_or(""))?;
        let mut y = Zeroizing::new([0u8; 32]);
        getrandom::fill(&mut y[..]).map_err(|_| ErrorTag::AuthBadShare)?;
        let share_v = pairing::verifier_share(&y, &invite.w0);
        let context = pairing::context(GENERATION, &invite.id, hello, &theirs);
        let ours = self.saved(self.host())?.verifying_key();
        let parties = pairing::Parties {
            context: &context,
            prover_key: key.as_bytes(),
            verifier_key: ours.as_bytes(),
            share_p: &share_p,
            share_v: &share_v,
        };
        let keys = pairing::verifier_finish(&y, &invite.w0, &invite.record, &parties)?;
        let reply = json!({"type": "pair_reply", "pairing_id": invite.id,
            "key": b64url_encode(ours.as_bytes()), "share": b64url_encode(&share_v),
            "confirm": b64url_encode(&keys.confirm_v)});
        say(write, &reply).await.map_err(broken)?;
        let confirm = timeout(Duration::from_secs(30), read.next())
            .await
            .map_err(|_| ErrorTag::MeaningExpired)?
            .map_err(broken)?
            .ok_or(ErrorTag::ParseMalformed)?;
        let m = decode_value(Target::Pairing, &confirm)?;
        if m["type"] != "pair_confirm" || m["pairing_id"] != invite.id.as_str() {
            return Err(ErrorTag::MeaningUnknownOperation);
        }
        pairing::check_confirmation(
            &keys.k_confirm_p,
            &share_v,
            m["confirm"].as_str().unwrap_or(""),
        )?;
        let kid = key_id(&key);
        let text = b64url_encode(key.as_bytes());
        self.saved(self.change(|d| {
            let after = invite.after.as_deref();
            d.logins.pair(&kid, &text, &invite.label, after, now_ms());
            // Pairing on this host is the person's yes where no latch decides.
            if self.latch.is_none() {
                d.logins.grant(&kid);
            }
        }))?;
        self.wants();
        Ok(kid)
    }

    async fn device(self: Arc<Self>, stream: UnixStream) -> Result<()> {
        let (read, mut write) = stream.into_split();
        let mut read = Lines::new(read);
        let first = timeout(Duration::from_secs(5), read.next()).await??;
        match first.as_deref() {
            Some(b"pair") => self.pair(&mut read, &mut write).await?,
            Some(b"sync") => {
                let mut patience = UNKNOWN;
                while let Ok(line) = timeout(patience, read.next()).await {
                    let Some(line) = line? else { break };
                    let mut live = false;
                    if let Some(reply) = self.line(&line, &mut live).await {
                        say(&mut write, &reply).await?;
                        if live {
                            patience = SILENT;
                        } else if reply["type"] == "reply" {
                            // A removed one has heard so, and takes no place.
                            break;
                        }
                    }
                }
            }
            _ => {}
        }
        write.shutdown().await?;
        Ok(())
    }

    // The person.

    async fn person(self: Arc<Self>, stream: UnixStream) -> Result<()> {
        use std::os::unix::fs::MetadataExt;
        if stream.peer_cred()?.uid() != fs::metadata(&self.dir)?.uid() {
            return Ok(());
        }
        let (read, mut write) = stream.into_split();
        let mut read = Lines::new(read);
        let Some(line) = timeout(Duration::from_secs(5), read.next()).await?? else {
            return Ok(());
        };
        let request: V = serde_json::from_slice(&line)?;
        let answer = match request["op"].as_str() {
            Some("pair") => self.invite(&request, &mut read, &mut write).await,
            Some("status") => Ok(self.report()),
            Some("new-key") => self.new_key(),
            _ => self
                .change(|d| change(d, &self.dir, &request))
                .and_then(|out| out),
        };
        // Whoever asked for a deletion hears once the browser has done it.
        let answer = match answer {
            Ok(mut v) if matches!(request["op"].as_str(), Some("remove" | "delete")) => {
                let done = timeout(PATIENCE, async {
                    while self.blocked().is_some() {
                        sleep(Duration::from_millis(50)).await;
                    }
                });
                let done = done.await.is_ok();
                // A browser elsewhere is not the one that has them.
                if !done || !self.inner().disk.logins.todo().is_empty() {
                    v["pending"] = json!(true);
                }
                v
            }
            Ok(v) => v,
            Err(e) => json!({"error": e.to_string()}),
        };
        say(&mut write, &answer).await?;
        write.shutdown().await?;
        Ok(())
    }

    fn report(&self) -> V {
        let switch = self.switch();
        let inner = self.inner();
        let logins = &inner.disk.logins;
        let label = |f: &From| logins.keys.get(&f.key).map(|k| k.label.clone());
        let sites: Vec<V> = logins
            .sites
            .iter()
            .map(|(name, s)| {
                json!({"site": name, "selected": s.selected, "stored": s.jar.is_some(),
                    "from": s.jar.as_ref().and_then(|j| label(&j.from)),
                    "moving": s.checking.is_some(), "deleting": s.todo.is_some(),
                    "note": inner.notes.get(name)})
            })
            .collect();
        json!({"sync": switch, "able": self.able, "latch": self.latch.is_some(),
            "devices": devices(logins),
            "removed": removed(logins),
            "sites": sites, "recipes": self.recipes.keys().collect::<Vec<_>>(),
            "problem": inner.problem})
    }

    /// Replaces the key jars are sealed to. One on its way is refused, and its
    /// device exports again.
    fn new_key(&self) -> Result<V> {
        let vault = self
            .inner()
            .vault
            .clone()
            .context("No device has paired yet")?;
        let sealing = vault.sealing()?;
        self.change(|d| {
            d.sealing = Some(sealing);
            d.logins.state_seq += 1;
        })?;
        Ok(json!({"changed": true}))
    }

    /// Makes the key store and sealing key on first use, then shows a code
    /// and waits until a device has used it, it runs out or the person goes.
    async fn invite(&self, request: &V, read: &mut Lines, write: &mut OwnedWriteHalf) -> Result<V> {
        if !self.able {
            bail!("This session's browser cannot take synced logins")
        }
        if !self.on() {
            bail!("Login sync is off for this session")
        }
        let after = match request["after"].as_str() {
            None => None,
            Some(id) => {
                let inner = self.inner();
                let keys = inner.disk.logins.keys.iter();
                // A removed key counts too: that is why a device pairs again.
                let mut kid = keys
                    .filter(|(kid, _)| short(kid) == id)
                    .map(|(kid, _)| kid.clone());
                Some(kid.next().context("No such device")?)
            }
        };
        let label = request["label"].as_str().unwrap_or("Browser").to_owned();
        if serde_json::from_value::<latch_seam::types::DeviceLabel>(json!(label)).is_err()
            || label.is_empty()
            || label.chars().any(char::is_control)
        {
            bail!("Use a name of 1 to 64 characters")
        }
        if self.inner().vault.is_none() {
            let made = Arc::new(match Vault::open(&self.dir, true).await? {
                Some(vault) => vault,
                None => bail!("No key"),
            });
            let sealing = self.inner().disk.sealing.clone();
            let opens = sealing.is_some_and(|s| made.holds(&s));
            if !opens {
                let sealing = made.sealing()?;
                self.change(|d| {
                    // Whatever an older key sealed is lost.
                    d.logins.drop_jars();
                    d.sealing = Some(sealing);
                })?;
            }
            let mut inner = self.inner();
            inner.vault = Some(made);
            inner.problem = None;
        }
        let mut number = [0u8; 8];
        getrandom::fill(&mut number).map_err(|e| anyhow::anyhow!("No randomness: {e}"))?;
        let code = Zeroizing::new(format!("{:06}", u64::from_be_bytes(number) % 1_000_000));
        let id = uuid::Uuid::new_v4().simple().to_string();
        let (secrets, record) = {
            let (code, id) = (code.clone(), id.clone());
            tokio::task::spawn_blocking(move || {
                let s = pairing::derive(&code, &id)?;
                let record = pairing::registration(&s.w1);
                Ok::<_, pairing::DeriveError>((Zeroizing::new(s.w0), record))
            })
            .await?
            .map_err(|_| anyhow::anyhow!("Could not make a code"))?
        };
        let (done, waiting) = oneshot::channel();
        let until = now_ms() + CODE_MS;
        // A newer code replaces an older one.
        self.inner().invite = Some(Invite {
            id: id.clone(),
            w0: secrets,
            record,
            label,
            after,
            until,
            done,
        });
        say(write, &json!({"code": &*code, "until": until})).await?;
        let outcome = tokio::select! {
            told = waiting => told.unwrap_or(Err("A newer code replaced this one")),
            _ = read.next() => Err("Stopped"),
            _ = sleep(Duration::from_millis(CODE_MS)) => Err("Nobody used the code in time"),
        };
        {
            let mut inner = self.inner();
            if inner.invite.as_ref().is_some_and(|i| i.id == id) {
                inner.invite = None;
            }
        }
        let kid = outcome.map_err(|why| anyhow::anyhow!(why))?;
        let member = self.inner().disk.logins.member(&kid);
        Ok(json!({"paired": short(&kid), "member": member}))
    }

    /// Takes devices' and the person's connections until the service ends.
    pub fn listen(self: &Arc<Self>, devices: UnixListener, person: UnixListener) {
        let limit = Arc::new(tokio::sync::Semaphore::new(16));
        for (listener, is_person) in [(devices, false), (person, true)] {
            let (sync, limit) = (self.clone(), limit.clone());
            tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        sleep(Duration::from_millis(100)).await;
                        continue;
                    };
                    let sync = sync.clone();
                    let permit = limit.clone().acquire_owned().await;
                    tokio::spawn(async move {
                        // A peer that breaks off is no news.
                        let _ = if is_person {
                            sync.person(stream).await
                        } else {
                            sync.device(stream).await
                        };
                        drop(permit);
                    });
                }
            });
        }
    }
}

const NOTHING: &[u8] = br#"{"cookies":[],"local_storage":[],"indexed_db":[],"opfs":[]}"#;

fn signed_out(recipe: &SiteRecipe) -> Before {
    Before {
        from: None,
        file: None,
        version: recipe.version.get(),
    }
}

/// The items of an opened jar, once they are all the recipe's.
fn contents(plain: &Values, recipe: &SiteRecipe) -> Result<Values, ErrorTag> {
    let jar: JarContents = decode_bytes(Target::JarContents, plain.bytes())?;
    check_jar_contents(&jar, recipe)?;
    let items = json!({"cookies": jar.cookies, "local_storage": jar.local_storage,
        "indexed_db": jar.indexed_db, "opfs": jar.opfs});
    serde_json::to_vec(&items)
        .map(Values::new)
        .map_err(|_| ErrorTag::SchemaInvalid)
}

fn caps(names: &[&str]) -> Vec<Capability> {
    let all = names.iter();
    all.filter_map(|c| serde_json::from_value(json!(c)).ok())
        .collect()
}

fn tool() -> V {
    json!({"name": "browser-relay", "version": env!("CARGO_PKG_VERSION")})
}

fn failed(tag: ErrorTag) -> V {
    json!({"type": "error", "tag": tag})
}

async fn say(write: &mut OwnedWriteHalf, line: &V) -> Result<()> {
    let line = format!("{line}\n");
    timeout(Duration::from_secs(10), write.write_all(line.as_bytes())).await??;
    Ok(())
}

/// Lines of at most one message each. A longer one ends the connection.
struct Lines(BufReader<OwnedReadHalf>);
impl Lines {
    fn new(read: OwnedReadHalf) -> Self {
        Self(BufReader::new(read))
    }
    async fn next(&mut self) -> Result<Option<Vec<u8>>> {
        let mut line = Vec::new();
        let limit = MAX_MESSAGE_BYTES as u64 + 1;
        (&mut self.0)
            .take(limit)
            .read_until(b'\n', &mut line)
            .await?;
        if line.is_empty() {
            return Ok(None);
        }
        if line.pop() != Some(b'\n') {
            bail!("A line is too long or cut off")
        }
        Ok(Some(line))
    }
}

/// `browser-relay-core --sync SESSION_DIR`: one request of the person's from
/// stdin, and each line of the answer. The running service does it; if there
/// is none, this changes the state and the next start does the rest.
pub fn main(dir: &Path) -> Result<()> {
    use std::io::{BufRead, Write};
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line)?;
    let request: V = serde_json::from_str(&line).context("Invalid request")?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("service.lock"))?;
    let mut out = std::io::stdout();
    match lock.try_lock() {
        Ok(()) => {
            let answer = offline(dir, &request).unwrap_or_else(|e| json!({"error": e.to_string()}));
            writeln!(out, "{answer}")?;
        }
        Err(fs::TryLockError::WouldBlock) => {
            let mut stream = std::os::unix::net::UnixStream::connect(dir.join(PERSON))
                .context("The session is starting or stopping. Try again in a moment")?;
            writeln!(stream, "{request}")?;
            for line in std::io::BufReader::new(stream).lines() {
                writeln!(out, "{}", line?)?;
                out.flush()?;
            }
        }
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

fn offline(dir: &Path, request: &V) -> Result<V> {
    if request["op"] == "pair" || request["op"] == "new-key" {
        bail!("Start this session first")
    }
    let found = read(dir)?;
    let blank = found.is_none();
    let mut disk = found.unwrap_or_default();
    if request["op"] == "status" {
        let sync = match above(dir) {
            Some(true) => "locked",
            Some(false) => "off",
            None if disk.logins.on => "on",
            None => "off",
        };
        let sites: Vec<V> = disk
            .logins
            .sites
            .iter()
            .map(|(name, s)| {
                json!({"site": name, "selected": s.selected, "stored": s.jar.is_some(),
                    "deleting": s.todo.is_some()})
            })
            .collect();
        return Ok(
            json!({"sync": sync, "stopped": true, "latch": latch::setting(dir).is_some(),
            "devices": devices(&disk.logins), "removed": removed(&disk.logins),
            "sites": sites}),
        );
    }
    // What the last run left is undone before anything else changes.
    disk.logins.reopen();
    let mut answer = change(&mut disk, dir, request)?;
    if !blank || request["op"] == "switch" {
        write(dir, &disk)?;
        vault::sweep(dir, &disk.logins.files())?;
    }
    if !disk.logins.todo().is_empty() {
        answer["pending"] = json!(true);
    }
    Ok(answer)
}

#[cfg(test)]
mod tests;
