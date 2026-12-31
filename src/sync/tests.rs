//! Login sync against a stand-in for the actor and the browser: what a login's
//! move leaves behind when it ends well, badly, or not at all.
use super::*;
use ed25519_dalek::Signer as _;
use hpke::{Deserializable, Serializable, rand_core::SeedableRng};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

/// The browser: the items each site's login is made of, and which logins the
/// site takes. A login's cookie value is whose it is.
#[derive(Default)]
struct Browser {
    items: BTreeMap<String, V>,
    valid: BTreeSet<String>,
    /// The site does not answer, or the browser fails to load.
    silent: bool,
    broken: bool,
    /// It takes its time to read out what it holds.
    slow: bool,
    asked: Vec<String>,
}
impl Browser {
    fn who(&self) -> String {
        let items = self.items.get("shop.test").cloned().unwrap_or_default();
        items["cookies"][0]["value"].as_str().unwrap_or("").into()
    }
}

struct Bench {
    dir: PathBuf,
    sync: Arc<Sync>,
    browser: Arc<Mutex<Browser>>,
    /// Imports wait here while it is set.
    gate: Arc<AtomicBool>,
    /// The actor refuses the browser: a person has it.
    person: Arc<AtomicBool>,
    key: [u8; 32],
}

fn recipe() -> V {
    json!({"type":"site_recipe","site":"shop.test","version":1,"origins":["https://shop.test"],
        "cookies":[{"name":"sid","domain":"shop.test","host_only":true,"path":"/"}],
        "local_storage":[{"origin":"https://shop.test","key":"token"}],"indexed_db":[],"opfs":[],
        "logged_in":{"type":"fetch","url":"https://shop.test/me","status":[200]}})
}
fn items(who: &str) -> V {
    json!({"cookies":[{"name":"sid","domain":"shop.test","host_only":true,"path":"/","value":who,
            "secure":true,"http_only":true,"same_site":"lax"}],
        "local_storage":[{"origin":"https://shop.test","key":"token","value":format!("{who}-token")}],
        "indexed_db":[],"opfs":[]})
}

/// Does as the actor and driver do with each order.
async fn act(
    mut orders: UnboundedReceiver<Order>,
    browser: Arc<Mutex<Browser>>,
    gate: Arc<AtomicBool>,
    person: Arc<AtomicBool>,
) {
    while let Some(order) = orders.recv().await {
        match order {
            Order::Hold { must, ready } => {
                let _ = ready.send(must || !person.load(Ordering::SeqCst));
            }
            Order::Free | Order::Latch(_) => {}
            Order::Ask { ask, told } => {
                let op = ask["op"].as_str().unwrap().to_owned();
                while op == "load" && gate.load(Ordering::SeqCst) {
                    sleep(Duration::from_millis(2)).await;
                }
                while op == "read" && browser.lock().unwrap().slow {
                    sleep(Duration::from_millis(2)).await;
                }
                let site = ask["recipe"]["site"].as_str().unwrap().to_owned();
                let mut b = browser.lock().unwrap();
                b.asked.push(op.clone());
                let answer = match op.as_str() {
                    "check" if b.silent => json!({"state":"unknown"}),
                    "check" => {
                        json!({"state": if b.valid.contains(&b.who()) {"in"} else {"out"}})
                    }
                    "read" => json!({"items": b.items.get(&site)}),
                    // Half of it stays, as when a browser dies part way.
                    _ if b.broken && ask["items"]["cookies"][0].is_object() => {
                        let mut half = ask["items"].clone();
                        half["local_storage"] = json!([]);
                        b.items.insert(site, half);
                        json!({"error":"mismatch"})
                    }
                    _ => {
                        b.items.insert(site, ask["items"].clone());
                        json!({"loaded": true})
                    }
                };
                let _ = told.send(answer);
            }
        }
    }
}

impl Bench {
    fn new() -> Self {
        let account = std::env::temp_dir()
            .join(uuid::Uuid::new_v4().to_string())
            .join(".browser-relay");
        let dir = account.join("demo");
        fs::create_dir_all(&dir).unwrap();
        let key = [7; 32];
        let browser: Arc<Mutex<Browser>> = Arc::default();
        browser
            .lock()
            .unwrap()
            .items
            .insert("shop.test".into(), serde_json::from_slice(NOTHING).unwrap());
        let mut bench = Self {
            sync: Self::start(&dir, &browser, &key, &Arc::default(), &Arc::default(), None),
            dir,
            browser,
            gate: Arc::default(),
            person: Arc::default(),
            key,
        };
        let sealing = bench.sync.inner().vault.clone().unwrap().sealing().unwrap();
        bench.sync.change(|d| d.sealing = Some(sealing)).unwrap();
        bench.restart();
        bench
    }
    fn start(
        dir: &Path,
        browser: &Arc<Mutex<Browser>>,
        key: &[u8; 32],
        gate: &Arc<AtomicBool>,
        person: &Arc<AtomicBool>,
        latch: Option<Arc<Latch>>,
    ) -> Arc<Sync> {
        let (orders, rx) = unbounded_channel();
        let recipes = dir.join("recipes");
        fs::create_dir_all(&recipes).unwrap();
        fs::write(recipes.join("shop.json"), recipe().to_string()).unwrap();
        let sync = Sync::open_with(dir, latch, true, orders, Some(recipes)).unwrap();
        sync.inner().vault = Some(Arc::new(Vault::new(dir, key).unwrap()));
        tokio::spawn(act(rx, browser.clone(), gate.clone(), person.clone()));
        sync
    }
    /// A new service over the same directory and browser. The old one, if it
    /// was in the middle of something, is dead: it writes no more.
    fn restart(&mut self) {
        self.gate = Arc::default();
        self.sync = Self::start(
            &self.dir,
            &self.browser,
            &self.key,
            &self.gate,
            &self.person,
            None,
        );
    }
    async fn settled(&self) {
        let turn = self.sync.turn.clone().lock_owned().await;
        assert!(!self.sync.settle(&turn, None).await);
    }
    fn who(&self) -> String {
        self.browser.lock().unwrap().who()
    }
    fn signs_in(&self, who: &str) {
        let mut b = self.browser.lock().unwrap();
        b.valid.insert(who.into());
        b.items.insert("shop.test".into(), items(who));
    }
    fn files(&self) -> usize {
        fs::read_dir(self.dir.join("sync")).map_or(0, |d| d.count())
    }
}

/// A device, as the extension behaves.
struct Device {
    key: SigningKey,
    seq: u64,
    logouts: u64,
}
impl Device {
    fn paired(b: &Bench, n: u8, after: Option<&Device>) -> Self {
        let key = SigningKey::from_bytes(&[n; 32]);
        let public = b64url_encode(key.verifying_key().as_bytes());
        let me = Self {
            key,
            seq: 0,
            logouts: after.map_or(0, |d| d.logouts),
        };
        let (kid, was) = (me.kid(), after.map(Device::kid));
        b.sync
            .change(|d| {
                d.logins.pair(&kid, &public, "Laptop", was.as_deref(), 1);
                d.logins.grant(&kid);
            })
            .unwrap();
        me
    }
    fn kid(&self) -> String {
        key_id(&self.key.verifying_key())
    }
    fn frame(&mut self, b: &Bench, kind: &str) -> V {
        self.seq += 1;
        let state = b.sync.state(&self.kid());
        let mut f = json!({"type":kind,"seq":self.seq,"logouts":self.logouts,"site":"shop.test"});
        if kind != "logout" {
            // A removed device is told of no site.
            f["epoch"] = json!(state["sites"][0]["epoch"].as_u64().unwrap_or(0));
        }
        f
    }
    fn jar(&mut self, b: &Bench, who: &str, replace: bool) -> V {
        let mut f = self.frame(b, "jar");
        let state = b.sync.state(&self.kid());
        let (at, epoch) = (now_ms(), f["epoch"].as_u64().unwrap());
        let mut plain = items(who);
        plain["type"] = json!("jar_contents");
        plain["site"] = json!("shop.test");
        plain["recipe_version"] = json!(1);
        let public = b64url_decode(state["sealing_key"].as_str().unwrap()).unwrap();
        type Kem = hpke::kem::X25519HkdfSha256;
        let public = <Kem as hpke::Kem>::PublicKey::from_bytes(&public).unwrap();
        let aad = jar_aad(&self.kid(), "shop.test", [epoch, 1, self.logouts, at]);
        let (enc, ct) =
            hpke::single_shot_seal::<hpke::aead::ChaCha20Poly1305, hpke::kdf::HkdfSha256, Kem, _>(
                &hpke::OpModeS::Base,
                &public,
                b"latch-seam/v1/sync-jar",
                plain.to_string().as_bytes(),
                &aad,
                &mut rand_chacha::ChaCha20Rng::seed_from_u64(self.seq),
            )
            .unwrap();
        f["recipe_version"] = json!(1);
        f["sealing_key"] = state["sealing_key"].clone();
        f["exported_at_ms"] = json!(at);
        f["replace"] = json!(replace);
        f["sealed"] = json!({"enc": b64url_encode(&enc.to_bytes()), "ct": b64url_encode(&ct)});
        f
    }
    fn signed(&self, frame: &V) -> String {
        let e = sign_envelope(&self.key, PayloadType::Sync, frame.to_string().as_bytes()).unwrap();
        json!({"type":"frame","frame":e}).to_string()
    }
    /// Sends it and returns the outcome, or the error's tag.
    async fn send(&self, b: &Bench, frame: V) -> String {
        let reply = b
            .sync
            .line(self.signed(&frame).as_bytes(), &mut false)
            .await
            .unwrap();
        if reply["type"] == "error" {
            return reply["tag"].as_str().unwrap().into();
        }
        // Every reply is one the extension takes.
        let bytes = reply.to_string();
        decode_value(Target::SyncToExtension, bytes.as_bytes()).unwrap();
        let reply: V = latch_seam::sign::open_as(
            &serde_json::from_value(reply["reply"].clone()).unwrap(),
            &[b.sync.host().unwrap().verifying_key()],
            PayloadType::SyncReply,
            Target::SyncReply,
        )
        .unwrap();
        assert_eq!(reply["seq"], frame["seq"]);
        reply["outcome"].as_str().unwrap().into()
    }
    async fn select(&mut self, b: &Bench) {
        let f = self.frame(b, "select");
        assert_eq!(self.send(b, f).await, "select");
    }
    /// Signs in as `who` at the site, sends the login and waits until it is
    /// settled either way.
    async fn sync(&mut self, b: &Bench, who: &str, replace: bool) -> String {
        let f = self.jar(b, who, replace);
        let outcome = self.send(b, f).await;
        b.settled().await;
        outcome
    }
}

fn valid(b: &Bench, who: &[&str]) {
    b.browser.lock().unwrap().valid = who.iter().map(|w| w.to_string()).collect();
}

/// A session nobody syncs to leaves nothing behind.
#[tokio::test]
async fn nothing_is_written_before_a_device_pairs() {
    let dir = std::env::temp_dir()
        .join(uuid::Uuid::new_v4().to_string())
        .join("demo");
    fs::create_dir_all(&dir).unwrap();
    let sync = Sync::open_with(&dir, None, true, unbounded_channel().0, None).unwrap();
    sync.removed(&BTreeSet::from(["gone".to_string()])).unwrap();
    sync.person_in().await;
    sync.restore().await;
    let turn = sync.turn.clone().lock_owned().await;
    assert!(!sync.settle(&turn, None).await);
    let names = |d: &Path| fs::read_dir(d).unwrap().count();
    assert_eq!((names(&dir), names(dir.parent().unwrap())), (0, 1));
}

#[tokio::test]
async fn a_login_replaces_another_whole_and_nothing_old_stays() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann", "bob"]);
    assert_eq!(d.sync(&b, "ann", false).await, "import");
    assert_eq!((b.who().as_str(), b.files()), ("ann", 1));
    // One that works is not replaced unless the person says so.
    assert_eq!(d.sync(&b, "bob", false).await, "kept");
    assert_eq!(b.who(), "ann");
    assert_eq!(d.sync(&b, "bob", true).await, "import");
    assert_eq!((b.who().as_str(), b.files()), ("bob", 1));
    let site = b.sync.inner().disk.logins.sites["shop.test"].clone();
    assert!(site.checking.is_none() && site.todo.is_none());
}

#[tokio::test]
async fn a_login_the_site_refuses_is_rolled_back() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    d.sync(&b, "ann", false).await;
    let jar = b.sync.inner().disk.logins.sites["shop.test"].jar.clone();
    // The person signed out as Bob before this got here.
    assert_eq!(d.sync(&b, "bob", true).await, "import");
    assert_eq!(b.who(), "ann");
    assert_eq!(b.browser.lock().unwrap().items["shop.test"], items("ann"));
    assert_eq!(b.sync.inner().disk.logins.sites["shop.test"].jar, jar);
    assert_eq!(b.files(), 1);
    assert!(
        b.sync.report()["sites"][0]["note"]
            .as_str()
            .unwrap()
            .contains("did not accept")
    );
}

/// The brief's first milestone. Rollback restores bytes, not a session the
/// site has ended (SEAM C2): nobody is left signed in with a dead login.
#[tokio::test]
async fn rollback_after_the_site_logged_the_session_out_leaves_nobody_signed_in() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    d.sync(&b, "ann", false).await;
    b.gate.store(true, Ordering::SeqCst);
    let f = d.jar(&b, "bob", true);
    assert_eq!(d.send(&b, f).await, "import");
    // Ann is signed out at the site while Bob's login is being tried.
    valid(&b, &[]);
    b.gate.store(false, Ordering::SeqCst);
    b.settled().await;
    assert_eq!(
        b.browser.lock().unwrap().items["shop.test"],
        serde_json::from_slice::<V>(NOTHING).unwrap()
    );
    // Ann's jar is what it was: the site may take it again.
    assert!(b.sync.inner().disk.logins.sites["shop.test"].jar.is_some());
}

#[tokio::test]
async fn a_login_that_loads_in_part_is_rolled_back_whole() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    b.signs_in("live");
    b.browser.lock().unwrap().valid.insert("bob".into());
    b.browser.lock().unwrap().broken = true;
    let f = d.jar(&b, "bob", true);
    assert_eq!(d.send(&b, f).await, "import");
    // Its rollback fails the same way each time, so nobody is signed in.
    let mut tries = 0;
    loop {
        let turn = b.sync.turn.clone().lock_owned().await;
        if !b.sync.settle(&turn, None).await {
            break;
        }
        assert_eq!(b.sync.blocked(), Some(PURGING));
        tries += 1;
        assert!(tries < TRIES);
    }
    assert_eq!(b.who(), "");
    assert_eq!(b.files(), 0);
}

#[tokio::test]
async fn a_crash_at_any_write_leaves_the_old_login_or_the_new() {
    // At each state an import saves, a new service takes over from there.
    for cut in ["loading", "saved"] {
        let mut b = Bench::new();
        let mut d = Device::paired(&b, 1, None);
        d.select(&b).await;
        b.signs_in("live");
        valid(&b, &["live", "ann"]);
        b.gate.store(true, Ordering::SeqCst);
        let f = d.jar(&b, "ann", true);
        assert_eq!(d.send(&b, f).await, "import");
        assert!(
            b.sync.inner().disk.logins.sites["shop.test"]
                .checking
                .is_some()
        );
        if cut == "saved" {
            b.gate.store(false, Ordering::SeqCst);
            b.settled().await;
        } else {
            // Ann's login is in the browser and nobody has checked it.
            b.browser
                .lock()
                .unwrap()
                .items
                .insert("shop.test".into(), items("ann"));
        }
        b.restart();
        // Agents stay out until the browser is what the state says.
        assert!(b.sync.blocked().is_some());
        b.settled().await;
        assert!(b.sync.blocked().is_none());
        b.sync.restore().await;
        assert_eq!(b.who(), if cut == "saved" { "ann" } else { "live" });
        assert_eq!(b.files(), usize::from(cut == "saved"));
    }
}

/// The browser writes a change to disk late, so one killed soon after comes
/// back with the login from before.
#[tokio::test(start_paused = true)]
async fn a_browser_that_died_before_it_wrote_a_change_is_cleared() {
    for (after, comes_back) in [(0, true), (59, true), (61, false)] {
        for (change, now) in [("replaced", "bob"), ("deleted", ""), ("rolled back", "ann")] {
            let mut b = Bench::new();
            let mut d = Device::paired(&b, 1, None);
            d.select(&b).await;
            valid(&b, &["ann", "bob"]);
            d.sync(&b, "ann", false).await;
            b.sync.closed().unwrap();
            match change {
                "replaced" => drop(d.sync(&b, "bob", true).await),
                "deleted" => b.sync.removed(&BTreeSet::from([d.kid()])).unwrap(),
                _ => drop(d.sync(&b, "nobody", true).await),
            }
            b.settled().await;
            assert_eq!(b.who(), now);
            sleep(Duration::from_secs(after)).await;
            // It never keeps an agent out while this browser runs.
            assert!(b.sync.blocked().is_none());
            b.sync.written();
            if comes_back {
                b.browser
                    .lock()
                    .unwrap()
                    .items
                    .insert("shop.test".into(), items("ann"));
            }
            b.restart();
            assert_eq!(b.sync.blocked().is_some(), comes_back, "{change} {after}");
            b.settled().await;
            assert_eq!(b.who(), if comes_back { "" } else { now });
            // Only the login that is stored now is loaded.
            b.sync.restore().await;
            assert_eq!(b.who(), now, "{change} {after}");
            // It is known whose it is, so it goes with its device.
            b.sync.removed(&BTreeSet::from([d.kid()])).unwrap();
            b.settled().await;
            assert_eq!((b.who().as_str(), b.files()), ("", 0));
        }
    }
}

/// The worker drops the mark by itself, and a browser that closed has written
/// everything.
#[tokio::test(start_paused = true)]
async fn a_change_that_was_written_is_not_undone() {
    let marked = |b: &Bench| b.sync.inner().disk.logins.sites["shop.test"].unwritten;
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann", "bob"]);
    tokio::spawn(b.sync.clone().run());
    d.sync(&b, "ann", false).await;
    assert!(marked(&b));
    sleep(Duration::from_secs(50)).await;
    d.sync(&b, "bob", true).await;
    // The minute counts from the last change.
    sleep(Duration::from_secs(50)).await;
    assert!(marked(&b));
    sleep(Duration::from_secs(11)).await;
    assert!(!marked(&b));
    // Time while no browser runs does not count.
    d.sync(&b, "ann", true).await;
    b.sync.closed().unwrap();
    assert!(!marked(&b));
    b.restart();
    assert!(b.sync.blocked().is_none());
}

/// What the browser held is the only copy, so a password store that is locked
/// for now does not lose it.
#[tokio::test]
async fn a_rollback_waits_for_its_key() {
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    b.signs_in("live");
    b.gate.store(true, Ordering::SeqCst);
    let f = d.jar(&b, "ann", true);
    assert_eq!(d.send(&b, f).await, "import");
    b.browser
        .lock()
        .unwrap()
        .items
        .insert("shop.test".into(), items("ann"));
    b.restart();
    let vault = b.sync.inner().vault.take();
    let turn = b.sync.turn.clone().lock_owned().await;
    assert!(b.sync.settle(&turn, None).await);
    drop(turn);
    assert_eq!((b.sync.blocked(), b.files()), (Some(PURGING), 1));
    b.sync.inner().vault = vault;
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("live", 0));
    assert!(b.sync.blocked().is_none());
}

/// A login someone makes by hand after the synced one ended is theirs, and
/// outlives the device.
#[tokio::test]
async fn a_person_who_signs_in_after_a_synced_login_ended_keeps_theirs() {
    for ended in [true, false] {
        let b = Bench::new();
        let mut d = Device::paired(&b, 1, None);
        d.select(&b).await;
        valid(&b, &["ann"]);
        d.sync(&b, "ann", false).await;
        if ended {
            valid(&b, &[]);
        }
        b.sync.person_in().await;
        if ended {
            b.signs_in("live");
        }
        b.sync.removed(&BTreeSet::from([d.kid()])).unwrap();
        b.settled().await;
        assert_eq!(
            (b.who().as_str(), b.files()),
            (if ended { "live" } else { "" }, 0)
        );
    }
}

#[tokio::test]
async fn a_login_that_does_not_open_leaves_the_one_before_its_devices() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    d.sync(&b, "ann", false).await;
    // The site refuses this once, and the next login is not what it says.
    valid(&b, &[]);
    let mut f = d.jar(&b, "ann", false);
    f["exported_at_ms"] = json!(f["exported_at_ms"].as_u64().unwrap() + 1);
    assert_eq!(d.send(&b, f).await, "auth.bad_signature");
    valid(&b, &["ann"]);
    b.sync.removed(&BTreeSet::from([d.kid()])).unwrap();
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
}

#[tokio::test]
async fn deleting_sites_nobody_synced_takes_no_room() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    b.sync
        .change(|disk| (0..300).for_each(|n| disk.logins.delete(&format!("s{n}.test"))))
        .unwrap();
    d.select(&b).await;
    valid(&b, &["ann"]);
    assert_eq!(d.sync(&b, "ann", false).await, "import");
}

#[tokio::test]
async fn a_site_that_does_not_answer_changes_nothing() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    b.signs_in("live");
    b.browser.lock().unwrap().silent = true;
    assert_eq!(d.sync(&b, "ann", true).await, "busy");
    assert_eq!(b.who(), "live");
    assert_eq!(b.files(), 0);
}

#[tokio::test]
async fn a_person_at_the_browser_is_not_disturbed() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    b.person.store(true, Ordering::SeqCst);
    assert_eq!(d.sync(&b, "ann", false).await, "busy");
    assert_eq!(b.who(), "");
    b.person.store(false, Ordering::SeqCst);
    assert_eq!(d.sync(&b, "ann", false).await, "import");
}

#[tokio::test]
async fn removing_a_device_deletes_what_it_sent_and_nothing_else() {
    let b = Bench::new();
    let mut one = Device::paired(&b, 1, None);
    let mut two = Device::paired(&b, 2, None);
    one.select(&b).await;
    valid(&b, &["ann", "live"]);
    one.sync(&b, "ann", false).await;
    let gone = |d: &Device| BTreeSet::from([d.kid()]);
    b.sync.removed(&gone(&two)).unwrap();
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("ann", 1));
    b.sync.removed(&gone(&one)).unwrap();
    // No agent sees the browser before the login is out of it.
    assert_eq!(b.sync.blocked(), Some(PURGING));
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
    assert!(b.sync.blocked().is_none());
    // Both are refused from now on, and a late grant changes nothing.
    b.sync.granted(&one.kid());
    for d in [&mut one, &mut two] {
        let f = d.jar(&b, "ann", true);
        assert_eq!(d.send(&b, f).await, "not_member");
    }
    // A login a person made by hand is theirs.
    let mut three = Device::paired(&b, 3, None);
    b.signs_in("live");
    assert_eq!(three.sync(&b, "ann", false).await, "kept");
    b.sync.removed(&gone(&three)).unwrap();
    b.settled().await;
    assert_eq!(b.who(), "live");
}

#[tokio::test]
async fn a_removal_during_an_import_puts_back_the_login_before_it() {
    for mine in [false, true] {
        let b = Bench::new();
        let mut one = Device::paired(&b, 1, None);
        let mut two = Device::paired(&b, 2, None);
        one.select(&b).await;
        valid(&b, &["ann", "bob"]);
        let before = if mine { &mut two } else { &mut one };
        before.sync(&b, "ann", false).await;
        b.gate.store(true, Ordering::SeqCst);
        let f = two.jar(&b, "bob", true);
        assert_eq!(two.send(&b, f).await, "import");
        b.sync.removed(&BTreeSet::from([two.kid()])).unwrap();
        b.gate.store(false, Ordering::SeqCst);
        b.settled().await;
        // Not even the copy kept for the rollback, if it was that device's too.
        assert_eq!(b.who(), if mine { "" } else { "ann" });
        assert_eq!(b.files(), usize::from(!mine));
    }
}

/// A session whose browser is elsewhere (PLAN R6) neither gets a login nor is
/// held up by one owed to this host's own browser, which stays owed.
#[tokio::test]
async fn a_browser_elsewhere_is_no_place_for_a_login() {
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    d.sync(&b, "ann", false).await;
    b.sync.removed(&BTreeSet::from([d.kid()])).unwrap();
    let (orders, mut asked) = unbounded_channel();
    let away = Sync::open_with(&b.dir, None, false, orders, None).unwrap();
    assert!(away.blocked().is_none());
    away.person_in().await;
    away.restore().await;
    let turn = away.turn.clone().lock_owned().await;
    assert!(!away.settle(&turn, None).await);
    assert!(asked.try_recv().is_err());
    assert_eq!((b.who().as_str(), b.files()), ("ann", 0));
    b.restart();
    assert_eq!(b.sync.blocked(), Some(PURGING));
    b.settled().await;
    assert_eq!(b.who(), "");
}

/// The login of a device removed while another's is being looked at is neither
/// kept for a rollback nor taken for one a person made.
#[tokio::test]
async fn a_removal_while_another_devices_login_is_looked_at_comes_first() {
    for good in [true, false] {
        let b = Bench::new();
        let mut one = Device::paired(&b, 1, None);
        let mut two = Device::paired(&b, 2, None);
        one.select(&b).await;
        valid(&b, if good { &["ann", "bob"] } else { &["ann"] });
        one.sync(&b, "ann", false).await;
        b.browser.lock().unwrap().slow = true;
        let f = two.jar(&b, "bob", true);
        let (outcome, ()) = tokio::join!(two.send(&b, f), async {
            while b.browser.lock().unwrap().asked.last().unwrap() != "check" {
                sleep(Duration::from_millis(2)).await;
            }
            sleep(Duration::from_millis(20)).await;
            b.sync.removed(&BTreeSet::from([one.kid()])).unwrap();
            b.browser.lock().unwrap().slow = false;
        });
        assert_eq!(outcome, "busy");
        b.settled().await;
        assert_eq!((b.who().as_str(), b.files()), ("", 0));
        assert_eq!(two.sync(&b, "bob", true).await, "import");
        assert_eq!(b.who(), if good { "bob" } else { "" });
    }
}

/// Who takes over while a rollback is owed and nobody is signed in may sign in.
/// The rollback does not come after that.
#[tokio::test]
async fn a_rollback_that_waits_gives_way_to_a_person() {
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann", "bob"]);
    d.sync(&b, "ann", false).await;
    b.gate.store(true, Ordering::SeqCst);
    let f = d.jar(&b, "bob", true);
    assert_eq!(d.send(&b, f).await, "import");
    b.browser
        .lock()
        .unwrap()
        .items
        .insert("shop.test".into(), items("half"));
    b.restart();
    let vault = b.sync.inner().vault.take();
    b.sync.person_in().await;
    b.signs_in("live");
    b.sync.inner().vault = vault;
    b.settled().await;
    b.sync.removed(&BTreeSet::from([d.kid()])).unwrap();
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("live", 0));
}

/// Owen, 2026-12-22 (latch #95): a host that was off when the device was
/// removed deletes its logins when it catches up, before any agent acts.
#[tokio::test]
async fn a_host_that_was_off_deletes_the_logins_when_it_is_back() {
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    d.sync(&b, "ann", false).await;
    // Off: the person removes the device with no service running.
    let answer = offline(&b.dir, &json!({"op":"remove","id":short(&d.kid())})).unwrap();
    assert_eq!(answer["removed"][0]["label"], "Laptop");
    assert_eq!(answer["pending"], true);
    assert_eq!(b.files(), 0);
    assert_eq!(b.who(), "ann");
    b.restart();
    assert_eq!(b.sync.blocked(), Some(PURGING));
    b.settled().await;
    assert_eq!(b.who(), "");
    assert_eq!(b.sync.report()["devices"], json!([]));
}

#[tokio::test]
async fn a_logout_takes_that_devices_login_whatever_its_order() {
    let b = Bench::new();
    let mut old = Device::paired(&b, 1, None);
    old.select(&b).await;
    valid(&b, &["ann", "bob"]);
    let late = old.jar(&b, "ann", false);
    old.sync(&b, "ann", false).await;
    old.logouts = 1;
    let logout = old.frame(&b, "logout");
    assert_eq!(old.send(&b, logout.clone()).await, "logout");
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
    // A login from before it comes too late.
    assert_eq!(old.send(&b, late).await, "replay");
    // The device's next key: its earlier one has no say over what this sends.
    let mut new = Device::paired(&b, 2, Some(&old));
    assert_eq!(new.sync(&b, "bob", false).await, "import");
    old.logouts = 9;
    let again = old.frame(&b, "logout");
    old.send(&b, again).await;
    b.settled().await;
    assert_eq!(b.who(), "bob");
    // The other way round it does, though it may have counted from 0.
    let mut newest = Device::paired(&b, 3, Some(&new));
    newest.logouts = 1;
    let logout = newest.frame(&b, "logout");
    assert_eq!(newest.send(&b, logout).await, "logout");
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
}

#[tokio::test]
async fn off_refuses_and_rolls_back_and_strict_locks_it() {
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    b.gate.store(true, Ordering::SeqCst);
    let f = d.jar(&b, "ann", false);
    assert_eq!(d.send(&b, f).await, "import");
    let switch = |on: bool| change_now(&b.sync, json!({"op":"switch","on":on}));
    switch(false).unwrap();
    b.gate.store(false, Ordering::SeqCst);
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
    assert_eq!(d.sync(&b, "ann", false).await, "sync_off");
    switch(true).unwrap();
    assert_eq!(d.sync(&b, "ann", false).await, "import");
    // Strict locks it off, and no switch or restart turns it on.
    fs::write(
        b.dir.join("action-policy.json"),
        r#"{"enforced":true,"level":"strict"}"#,
    )
    .unwrap();
    assert_eq!(b.sync.switch(), "locked");
    assert_eq!(d.sync(&b, "ann", true).await, "sync_off");
    let state = b.sync.state(&d.kid());
    assert_eq!(
        (&state["sync"], &state["locked"]),
        (&json!("off"), &json!(true))
    );
    assert!(switch(true).unwrap_err().to_string().contains("locked"));
    // Nor does the end of the lock.
    b.sync.locks().unwrap();
    fs::remove_file(b.dir.join("action-policy.json")).unwrap();
    assert_eq!(b.sync.switch(), "off");
    fs::write(
        b.dir.join("action-policy.json"),
        r#"{"enforced":true,"level":"strict"}"#,
    )
    .unwrap();
    b.restart();
    fs::remove_file(b.dir.join("action-policy.json")).unwrap();
    assert_eq!(b.sync.switch(), "off");
    // The account's switch covers every session, and its lock too.
    let account = b.dir.parent().unwrap().join(ACCOUNT);
    fs::write(&account, r#"{"locked":false}"#).unwrap();
    assert!(change_now(&b.sync, json!({"op":"switch","on":true})).is_err());
    fs::write(&account, "not json").unwrap();
    assert_eq!(b.sync.switch(), "locked");
}

fn change_now(sync: &Sync, request: V) -> Result<V> {
    sync.change(|d| change(d, &sync.dir, &request))?
}

#[tokio::test]
async fn a_stored_login_comes_back_when_the_browser_lost_it() {
    let mut b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann", "live"]);
    d.sync(&b, "ann", false).await;
    b.browser
        .lock()
        .unwrap()
        .items
        .insert("shop.test".into(), serde_json::from_slice(NOTHING).unwrap());
    b.restart();
    b.sync.restore().await;
    assert_eq!((b.who().as_str(), b.files()), ("ann", 1));
    // Never over one that works, and not while sync is off.
    b.signs_in("live");
    b.sync.restore().await;
    assert_eq!(b.who(), "live");
    b.browser
        .lock()
        .unwrap()
        .items
        .insert("shop.test".into(), serde_json::from_slice(NOTHING).unwrap());
    change_now(&b.sync, json!({"op":"switch","on":false})).unwrap();
    b.sync.restore().await;
    assert_eq!(b.who(), "");
}

#[tokio::test]
async fn a_deleted_site_stays_deleted_until_it_is_chosen_again() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    let late = d.jar(&b, "ann", false);
    let mut late = late;
    d.sync(&b, "ann", false).await;
    change_now(&b.sync, json!({"op":"delete","site":"shop.test"})).unwrap();
    b.settled().await;
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
    d.seq += 1;
    late["seq"] = json!(d.seq);
    assert_eq!(d.send(&b, late).await, "stale_epoch");
    assert_eq!(d.sync(&b, "ann", false).await, "not_selected");
    d.select(&b).await;
    assert_eq!(d.sync(&b, "ann", false).await, "import");
}

#[tokio::test]
async fn a_jar_opens_only_for_what_it_was_sealed_for() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann"]);
    // The export time is bound, so an old jar cannot be passed off as new.
    let mut f = d.jar(&b, "ann", false);
    f["exported_at_ms"] = json!(f["exported_at_ms"].as_u64().unwrap() + 1);
    assert_eq!(d.send(&b, f).await, "auth.bad_signature");
    // So is its sender.
    let mut other = Device::paired(&b, 2, None);
    let mut f = d.jar(&b, "ann", false);
    other.seq += 1;
    f["seq"] = json!(other.seq);
    assert_eq!(other.send(&b, f).await, "auth.bad_signature");
    assert_eq!((b.who().as_str(), b.files()), ("", 0));
    // A frame signed by nobody known, or changed after it was signed.
    let stranger = Device {
        key: SigningKey::from_bytes(&[9; 32]),
        seq: 1,
        logouts: 0,
    };
    let f = json!({"type":"logout","seq":1,"logouts":1,"site":"shop.test"});
    assert_eq!(stranger.send(&b, f).await, "auth.unknown_key");
}

/// latch grants a device to one key of this host. Where a person replaced that
/// key, the grants from before say nothing, and latch is asked again.
#[tokio::test]
async fn a_new_host_key_ends_every_grant_until_latch_gives_it_again() {
    let mut b = Bench::new();
    set_latch(&b);
    let start = |b: &mut Bench| {
        let latch = Latch::open(&b.dir).unwrap();
        b.sync = Bench::start(&b.dir, &b.browser, &b.key, &b.gate, &b.person, latch);
    };
    start(&mut b);
    let (kept, gone) = (Device::paired(&b, 1, None), Device::paired(&b, 2, None));
    b.sync.removed(&BTreeSet::from([gone.kid()])).unwrap();
    let is = |b: &Bench| {
        [&kept, &gone].map(|d| {
            b.sync.state(&d.kid())["membership"]
                .as_str()
                .unwrap()
                .to_owned()
        })
    };
    start(&mut b);
    assert_eq!(is(&b), ["member", "removed"], "the same key");
    fs::remove_file(b.dir.parent().unwrap().join("host.key")).unwrap();
    start(&mut b);
    assert_eq!(is(&b), ["pending", "removed"], "another key");
    start(&mut b);
    assert_eq!(is(&b), ["pending", "removed"], "and again");
    b.sync.granted(&kept.kid());
    start(&mut b);
    assert_eq!(is(&b), ["member", "removed"], "granted to the new key");
    // A state from before the key was noted does not say which it was.
    let path = b.dir.join(FILE);
    let mut disk: V = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(disk.as_object_mut().unwrap().remove("host").is_some());
    fs::write(&path, disk.to_string()).unwrap();
    start(&mut b);
    assert_eq!(is(&b), ["pending", "removed"], "a key nobody knows");
}

/// Has latch, which is not running, decide for this session from its next start.
fn set_latch(b: &Bench) {
    let provider = SigningKey::from_bytes(&[9; 32]);
    fs::write(
        b.dir.join(latch::FILE),
        json!({"provider": "latch", "socket": "/nowhere/provider.sock",
            "key": b64url_encode(provider.verifying_key().as_bytes())})
        .to_string(),
    )
    .unwrap();
}

/// #169: without latch nobody can say whom it removed while this host was off,
/// so every device it let in pairs again. Pairing is all that lets one in.
#[tokio::test]
async fn without_the_latch_that_let_them_in_devices_pair_again() {
    let mut b = Bench::new();
    let start = |b: &mut Bench| {
        let latch = Latch::open(&b.dir).unwrap();
        b.sync = Bench::start(&b.dir, &b.browser, &b.key, &b.gate, &b.person, latch);
    };
    set_latch(&b);
    start(&mut b);
    let (mut old, gone) = (Device::paired(&b, 1, None), Device::paired(&b, 2, None));
    b.sync.removed(&BTreeSet::from([gone.kid()])).unwrap();
    let is = |b: &Bench, d: &Device| b.sync.state(&d.kid())["membership"].clone();
    assert_eq!(is(&b, &old), "member");
    assert_eq!(b.sync.report()["latch"], true);
    fs::remove_file(b.dir.join(latch::FILE)).unwrap();
    for _ in 0..2 {
        start(&mut b);
        assert_eq!(is(&b, &old), "pending");
        assert_eq!(is(&b, &gone), "removed");
    }
    assert_eq!(b.sync.report()["latch"], false);
    let f = old.frame(&b, "select");
    assert_eq!(old.send(&b, f).await, "not_member");
    // Its sign-out still counts: that only ever takes a login away.
    let f = old.frame(&b, "logout");
    assert_eq!(old.send(&b, f).await, "logout");
    let mut new = Device::paired(&b, 3, Some(&old));
    new.select(&b).await;
    start(&mut b);
    assert_eq!(is(&b, &new), "member", "paired without latch, so it stays");
    assert_eq!(is(&b, &old), "pending");
}

/// #169: which sites sync here is for members only.
#[tokio::test]
async fn a_device_that_waits_for_latch_is_told_of_no_site() {
    let mut b = Bench::new();
    let mut member = Device::paired(&b, 1, None);
    member.select(&b).await;
    set_latch(&b);
    let latch = Latch::open(&b.dir).unwrap();
    b.sync = Bench::start(&b.dir, &b.browser, &b.key, &b.gate, &b.person, latch);
    let told = b.sync.state(&member.kid());
    assert_eq!(told["membership"], "pending");
    assert_eq!(told["sites"], json!([]));
    b.sync.granted(&member.kid());
    let told = b.sync.state(&member.kid());
    assert_eq!(told["membership"], "member");
    assert_eq!(told["sites"][0]["site"], "shop.test");
    assert_eq!(told["sites"][0]["selected"], true);
}

/// latch #103: whatever prints these, no login comes out.
#[tokio::test]
async fn nothing_prints_a_login() {
    let b = Bench::new();
    let mut d = Device::paired(&b, 1, None);
    d.select(&b).await;
    valid(&b, &["ann-secret"]);
    d.sync(&b, "ann-secret", false).await;
    let values = Values::new(items("ann-secret").to_string().into_bytes());
    let vault = b.sync.inner().vault.clone().unwrap();
    let disk = format!("{:?}", b.sync.inner().disk);
    let said = format!(
        "{values:?} {vault:?} {disk} {} {:?}",
        b.sync.report(),
        b.sync.state(&d.kid())
    );
    assert!(!said.contains("ann-secret"), "{said}");
    assert!(said.contains("Values("));
    // Nor does a file on disk hold it in the clear.
    for file in fs::read_dir(b.dir.join("sync"))
        .unwrap()
        .chain(fs::read_dir(&b.dir).unwrap())
    {
        let path = file.unwrap().path();
        if path.is_file() {
            assert!(
                !String::from_utf8_lossy(&fs::read(&path).unwrap()).contains("ann-secret"),
                "{path:?}"
            );
        }
    }
}

/// The extension seals the same bytes (login-extension.test.ts), so both
/// sides agree on SEAM's info string and associated data.
#[test]
fn the_associated_data_is_as_seam_writes_it() {
    let aad = jar_aad("kid", "shop.test", [0, 12, 3, 1_766_000_000_000]);
    let hex: String = aad.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        hex,
        concat!(
            "6c617463682d7365616d2f76312f73796e632d6a617200",
            "000000036b6964",
            "0000000973686f702e74657374",
            "0000000130",
            "000000023132",
            "0000000133",
            "0000000d31373636303030303030303030"
        )
    );
}

#[tokio::test]
async fn a_device_pairs_with_the_code_once() {
    let b = Bench::new();
    let (ours, theirs) = UnixStream::pair().unwrap();
    let (cli, admin) = UnixStream::pair().unwrap();
    tokio::spawn(b.sync.clone().person(admin));
    let (read, mut ask) = cli.into_split();
    let mut told = Lines::new(read);
    say(&mut ask, &json!({"op":"pair","label":"Laptop"}))
        .await
        .unwrap();
    let shown: V = serde_json::from_slice(&told.next().await.unwrap().unwrap()).unwrap();
    let code = shown["code"].as_str().unwrap().to_owned();
    tokio::spawn(b.sync.clone().device(ours));
    let device = SigningKey::from_bytes(&[5; 32]);
    let (read, mut write) = theirs.into_split();
    let mut read = Lines::new(read);
    write.write_all(b"pair\n").await.unwrap();
    let hello: V = serde_json::from_slice(&read.next().await.unwrap().unwrap()).unwrap();
    let id = hello["pairing_id"].as_str().unwrap();
    let secrets = pairing::derive(&code, id).unwrap();
    let mine = caps(&["seam.pairing", "seam.sync"]);
    let share = pairing::prover_share(&[3; 32], &secrets.w0);
    let key = device.verifying_key();
    say(
        &mut write,
        &json!({"type":"pair_share","generation":GENERATION,"tool":tool(),
        "capabilities":mine,"pairing_id":id,"key":b64url_encode(key.as_bytes()),
        "share":b64url_encode(&share)}),
    )
    .await
    .unwrap();
    let reply: V = serde_json::from_slice(&read.next().await.unwrap().unwrap()).unwrap();
    let host = public_key(reply["key"].as_str().unwrap()).unwrap();
    let share_v = pairing::share_from_wire(reply["share"].as_str().unwrap()).unwrap();
    let hello_caps: Vec<Capability> =
        serde_json::from_value(hello["capabilities"].clone()).unwrap();
    let context = pairing::context(GENERATION, id, &hello_caps, &mine);
    let keys = pairing::prover_finish(
        &[3; 32],
        &secrets,
        &pairing::Parties {
            context: &context,
            prover_key: key.as_bytes(),
            verifier_key: host.as_bytes(),
            share_p: &share,
            share_v: &share_v,
        },
    )
    .unwrap();
    pairing::check_confirmation(
        &keys.k_confirm_v,
        &share,
        reply["confirm"].as_str().unwrap(),
    )
    .unwrap();
    assert!(b.sync.report()["devices"].as_array().unwrap().is_empty());
    say(
        &mut write,
        &json!({"type":"pair_confirm","pairing_id":id,
        "confirm":b64url_encode(&keys.confirm_p)}),
    )
    .await
    .unwrap();
    let done: V = serde_json::from_slice(&told.next().await.unwrap().unwrap()).unwrap();
    assert_eq!(done, json!({"paired":short(&key_id(&key)),"member":true}));
    assert_eq!(b.sync.report()["devices"][0]["label"], "Laptop");
    // The code is used up.
    let (ours, theirs) = UnixStream::pair().unwrap();
    tokio::spawn(b.sync.clone().device(ours));
    let (read, mut write) = theirs.into_split();
    write.write_all(b"pair\n").await.unwrap();
    let again: V =
        serde_json::from_slice(&Lines::new(read).next().await.unwrap().unwrap()).unwrap();
    assert_eq!(again["type"], "error");
    let _ = device.sign(b"");
}

#[tokio::test]
async fn a_wrong_guess_uses_the_code_up() {
    let b = Bench::new();
    let (cli, admin) = UnixStream::pair().unwrap();
    tokio::spawn(b.sync.clone().person(admin));
    let (read, mut ask) = cli.into_split();
    let mut told = Lines::new(read);
    say(&mut ask, &json!({"op":"pair","label":"Laptop"}))
        .await
        .unwrap();
    told.next().await.unwrap().unwrap();
    let (ours, theirs) = UnixStream::pair().unwrap();
    tokio::spawn(b.sync.clone().device(ours));
    let (read, mut write) = theirs.into_split();
    let mut read = Lines::new(read);
    write.write_all(b"pair\n").await.unwrap();
    let hello: V = serde_json::from_slice(&read.next().await.unwrap().unwrap()).unwrap();
    let id = hello["pairing_id"].as_str().unwrap();
    let key = SigningKey::from_bytes(&[5; 32]).verifying_key();
    // A code that cannot be: codes are digits.
    let secrets = pairing::derive("guess", id).unwrap();
    let share = pairing::prover_share(&[3; 32], &secrets.w0);
    say(
        &mut write,
        &json!({"type":"pair_share","generation":GENERATION,"tool":tool(),
        "capabilities":caps(&["seam.pairing","seam.sync"]),"pairing_id":id,
        "key":b64url_encode(key.as_bytes()),"share":b64url_encode(&share)}),
    )
    .await
    .unwrap();
    read.next().await.unwrap().unwrap();
    say(
        &mut write,
        &json!({"type":"pair_confirm","pairing_id":id,"confirm":b64url_encode(&[0; 32])}),
    )
    .await
    .unwrap();
    let said: V = serde_json::from_slice(&read.next().await.unwrap().unwrap()).unwrap();
    assert_eq!(said["tag"], "auth.bad_confirmation");
    let done: V = serde_json::from_slice(&told.next().await.unwrap().unwrap()).unwrap();
    assert!(done["error"].as_str().unwrap().contains("right code"));
    assert!(b.sync.inner().invite.is_none());
    assert!(b.sync.report()["devices"].as_array().unwrap().is_empty());
}
