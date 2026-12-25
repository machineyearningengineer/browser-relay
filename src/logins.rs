//! What this host holds of people's synced logins, and every way that changes
//! (SEAM C2, P5 host side). Only state: no clock, socket or browser here, and
//! no login's value either. src/sync.rs saves it, talks to devices and makes
//! the browser match; spec/p5 replays against these same functions.
//!
//! One change is one atomic write of the whole state, so a crash leaves the
//! state before it or after it. What the browser must still do for a state is
//! part of that state (`Site::todo`), so a restart finishes it.
use latch_seam::{
    meaning::{SyncHost, decide_sync},
    types::{SyncFrame, SyncOutcome},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The most sites a state may name (`SyncState.sites`).
pub const SITES: usize = 256;

/// Whose login it is: the key that sent it, and that device's logout count
/// when it did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct From {
    pub key: String,
    pub logouts: u64,
}

/// A login kept on disk: `file` names the sealed file with its values.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Copy {
    #[serde(flatten)]
    pub from: From,
    pub file: String,
    pub version: u64,
}

/// What the browser held before an import. `file` is none if it was signed
/// out, `from` if a person signed in there by hand.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Before {
    pub from: Option<From>,
    pub file: Option<String>,
    pub version: u64,
}

/// An import between its first write to the browser and its check.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checking {
    pub jar: Option<Copy>,
    pub browser: Before,
}

/// What the browser must do before its login matches this state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Todo {
    /// Delete every item the recipe names.
    Clear,
    /// Put back what was there before an import.
    Restore(Before),
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Site {
    /// Counts deletions: a jar, select or delete made under an older one is void.
    pub epoch: u64,
    pub selected: bool,
    pub jar: Option<Copy>,
    /// Whose login the browser holds, if it came from a device.
    pub browser: Option<From>,
    pub checking: Option<Checking>,
    pub todo: Option<Todo>,
    /// Its login in the browser changed, and the browser may not have written
    /// that to disk. One killed now comes back with what was there before.
    pub unwritten: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Key {
    /// The Ed25519 public key, as SEAM writes it.
    pub key: String,
    pub label: String,
    pub paired: u64,
    /// Which device it belongs to, and how many keys that device had before
    /// it: a person says so when a device pairs again.
    pub device: u64,
    pub generation: u64,
    pub granted: bool,
    /// When the host applied its removal. Never undone.
    pub removed: Option<u64>,
    pub last_seq: u64,
    pub logouts: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Logins {
    pub state_seq: u64,
    /// The person's switch for this Identity. src/sync.rs adds the locks.
    pub on: bool,
    pub keys: BTreeMap<String, Key>,
    pub sites: BTreeMap<String, Site>,
}

impl Default for Logins {
    fn default() -> Self {
        Self {
            state_seq: 1,
            on: true,
            keys: BTreeMap::new(),
            sites: BTreeMap::new(),
        }
    }
}

/// What the host knows besides its own state when it decides a frame.
pub struct Now<'a> {
    pub on: bool,
    pub current: bool,
    pub sealing_key: &'a str,
    pub versions: &'a [u64],
    pub valid: bool,
    pub ms: u64,
}

/// A frame from a device, as far as the state cares.
pub fn named(frame: &SyncFrame) -> Option<(&str, u64, u64)> {
    Some(match frame {
        SyncFrame::State { .. } => return None,
        SyncFrame::Jar {
            site, seq, logouts, ..
        }
        | SyncFrame::Logout { site, seq, logouts }
        | SyncFrame::Select {
            site, seq, logouts, ..
        }
        | SyncFrame::Delete {
            site, seq, logouts, ..
        } => (site.as_str(), seq.get(), logouts.0),
    })
}

impl Site {
    /// Deletes every copy `gone` matches: the jar, the browser's login and
    /// what an unfinished import would put back.
    fn forget(&mut self, gone: impl Fn(&From) -> bool) {
        let is = |f: &Option<From>| f.as_ref().is_some_and(&gone);
        if self.jar.as_ref().is_some_and(|j| gone(&j.from)) {
            self.jar = None;
        }
        if let Some(c) = &mut self.checking {
            if c.jar.as_ref().is_some_and(|j| gone(&j.from)) {
                c.jar = None;
            }
            if is(&c.browser.from) {
                c.browser.from = None;
                c.browser.file = None;
            }
        }
        // While an import is checked its rollback settles the browser.
        if is(&self.browser) {
            self.browser = None;
            if self.checking.is_none() {
                self.todo = Some(Todo::Clear);
            }
        }
        if let Some(Todo::Restore(before)) = &self.todo
            && is(&before.from)
        {
            self.todo = Some(Todo::Clear);
        }
    }

    /// Ends an unfinished import with what was there before it.
    fn roll_back(&mut self) {
        let Some(c) = self.checking.take() else {
            return;
        };
        self.jar = c.jar;
        self.browser = c.browser.from.clone();
        self.todo = Some(match c.browser.file {
            Some(_) => Todo::Restore(c.browser),
            None => Todo::Clear,
        });
    }

    /// Every sealed file it still needs.
    fn files(&self) -> impl Iterator<Item = &String> {
        let restoring = match &self.todo {
            Some(Todo::Restore(b)) => b.file.as_ref(),
            _ => None,
        };
        let c = self.checking.as_ref();
        [
            self.jar.as_ref().map(|j| &j.file),
            c.and_then(|c| c.jar.as_ref()).map(|j| &j.file),
            c.and_then(|c| c.browser.file.as_ref()),
            restoring,
        ]
        .into_iter()
        .flatten()
    }
}

impl Logins {
    pub fn member(&self, key: &str) -> bool {
        self.keys
            .get(key)
            .is_some_and(|k| k.granted && k.removed.is_none())
    }

    /// The host's decision on a frame from a key paired here (SEAM C2), which
    /// changes nothing. None for a state read.
    pub fn judge(&self, key: &str, frame: &SyncFrame, now: &Now<'_>) -> Option<SyncOutcome> {
        let k = self.keys.get(key)?;
        let blank = Site::default();
        let site = named(frame).and_then(|(site, ..)| self.sites.get(site));
        let site = site.unwrap_or(&blank);
        decide_sync(
            frame,
            &SyncHost {
                member: self.member(key),
                last_seq: k.last_seq,
                logouts: k.logouts,
                sync_on: self.on && now.on,
                current: now.current,
                checking: site.checking.is_some(),
                sealing_key: now.sealing_key,
                recipe_versions: now.versions,
                epoch: site.epoch,
                selected: site.selected,
                valid_session: now.valid,
                now_ms: now.ms,
            },
        )
    }

    /// Records that a frame was decided, and what its outcome does. An
    /// `import` goes on with `begin`.
    pub fn take(&mut self, key: &str, frame: &SyncFrame, outcome: SyncOutcome) {
        let Some((site, seq, logouts)) = named(frame) else {
            return;
        };
        self.state_seq += 1;
        let Some(k) = self.keys.get_mut(key) else {
            return;
        };
        k.last_seq = k.last_seq.max(seq);
        match outcome {
            SyncOutcome::Logout => {
                k.logouts = k.logouts.max(logouts);
                self.log_out(key, site, logouts);
            }
            SyncOutcome::Select => {
                if let Some(site) = self.site(site) {
                    site.selected = true;
                }
            }
            SyncOutcome::Delete => {
                self.delete(site);
            }
            _ => {}
        }
    }

    /// Whether another site may be named.
    pub fn room(&self, site: &str) -> bool {
        self.sites.contains_key(site) || self.sites.len() < SITES
    }

    fn site(&mut self, name: &str) -> Option<&mut Site> {
        if !self.room(name) {
            return None;
        }
        Some(self.sites.entry(name.into()).or_default())
    }

    /// Deletes a site's logins from this device from before its logout number
    /// `logouts`, and every one sent by a key the device had before: a browser
    /// that was set up again may count from nothing.
    fn log_out(&mut self, key: &str, site: &str, logouts: u64) {
        let Some(k) = self.keys.get(key) else { return };
        let earlier: BTreeSet<&String> = self
            .keys
            .iter()
            .filter(|(_, o)| o.device == k.device && o.generation < k.generation)
            .map(|(id, _)| id)
            .collect();
        if let Some(site) = self.sites.get_mut(site) {
            site.forget(|f| earlier.contains(&f.key) || (f.key == key && f.logouts < logouts));
        }
    }

    /// Starts an import: `jar` is on disk and `before` is what the browser
    /// held. From here a crash rolls back.
    pub fn begin(&mut self, site: &str, jar: Copy, before: Before) {
        self.state_seq += 1;
        if let Some(site) = self.site(site) {
            let from = jar.from.clone();
            site.checking = Some(Checking {
                jar: site.jar.replace(jar),
                browser: before,
            });
            site.browser = Some(from);
        }
    }

    /// Ends an import after the site's logged-in check: `true` keeps it if it
    /// is still wanted, anything else puts back what was there.
    pub fn end(&mut self, site: &str, valid: bool) -> bool {
        self.state_seq += 1;
        let Some(site) = self.sites.get_mut(site) else {
            return false;
        };
        site.unwritten = true;
        // A removal, logout or switch may have taken it away meanwhile.
        if valid && site.checking.is_some() && site.browser.is_some() {
            site.checking = None;
            return true;
        }
        site.roll_back();
        false
    }

    /// The browser has done what `todo` said, if that has not changed since.
    pub fn done(&mut self, site: &str, todo: &Todo) {
        if let Some(site) = self.sites.get_mut(site)
            && site.todo.as_ref() == Some(todo)
        {
            self.state_seq += 1;
            site.todo = None;
            site.unwritten = true;
        }
    }

    /// The browser has written to disk what it holds for these sites.
    pub fn written(&mut self, which: impl Fn(&str) -> bool) {
        for (name, site) in &mut self.sites {
            site.unwritten &= !which(name);
        }
    }

    /// The browser starts again. Nobody knows whose login it holds where it
    /// stopped before it wrote the last change, so that one is deleted. The
    /// stored login, if there is one, is then loaded again.
    pub fn reopen(&mut self) {
        self.roll_back();
        for site in self.sites.values_mut().filter(|s| s.unwritten) {
            self.state_seq += 1;
            site.unwritten = false;
            if site.todo.is_none() {
                site.browser = None;
                site.todo = Some(Todo::Clear);
            }
        }
    }

    /// Gives up putting back what was there: it is deleted instead.
    pub fn abandon(&mut self, site: &str, todo: &Todo) {
        if let Some(site) = self.sites.get_mut(site)
            && site.todo.as_ref() == Some(todo)
        {
            site.browser = None;
            site.todo = Some(Todo::Clear);
        }
    }

    /// The browser no longer holds the login a device sent, so what a person
    /// signs in with next is theirs.
    pub fn lost(&mut self, site: &str) {
        if let Some(site) = self.sites.get_mut(site)
            && site.checking.is_none()
        {
            site.browser = None;
            // Nor does it get back what was there before, over that sign-in.
            if matches!(site.todo, Some(Todo::Restore(_))) {
                site.todo = None;
            }
        }
    }

    /// Rolls back every import a restart, the switch or the lock cut off.
    pub fn roll_back(&mut self) {
        for site in self.sites.values_mut() {
            if site.checking.is_some() {
                self.state_seq += 1;
                site.roll_back();
            }
        }
    }

    pub fn switch(&mut self, on: bool) {
        self.state_seq += 1;
        self.on = on;
        if !on {
            self.roll_back();
        }
    }

    /// Deletes a site from sync: its logins from devices go, a login made by
    /// hand stays, and devices must choose the site again.
    pub fn delete(&mut self, name: &str) {
        self.state_seq += 1;
        // Nothing was ever synced for one not here. Its name takes no room.
        if let Some(site) = self.sites.get_mut(name) {
            site.epoch += 1;
            site.selected = false;
            site.forget(|_| true);
        }
    }

    /// Deletes every stored jar, as turning sync off offers. The browser
    /// keeps its logins.
    pub fn drop_jars(&mut self) {
        self.state_seq += 1;
        for site in self.sites.values_mut() {
            site.jar = None;
        }
    }

    /// A device paired. `after` is the key it had before, if the person said
    /// this is the same device.
    pub fn pair(&mut self, id: &str, key: &str, label: &str, after: Option<&str>, ms: u64) {
        self.state_seq += 1;
        let was = after.and_then(|a| self.keys.get(a));
        let (device, generation) = match was {
            Some(k) => {
                let newest = self.keys.values().filter(|o| o.device == k.device);
                (
                    k.device,
                    newest.map(|o| o.generation).max().unwrap_or(0) + 1,
                )
            }
            None => (
                self.keys.values().map(|k| k.device).max().unwrap_or(0) + 1,
                1,
            ),
        };
        self.keys.entry(id.into()).or_insert_with(|| Key {
            key: key.into(),
            label: label.into(),
            paired: ms,
            device,
            generation,
            granted: false,
            removed: None,
            last_seq: 0,
            logouts: 0,
        });
    }

    /// The provider let the device in. Never undoes a removal.
    pub fn grant(&mut self, id: &str) {
        if let Some(k) = self.keys.get_mut(id)
            && !k.granted
        {
            k.granted = true;
            self.state_seq += 1;
        }
    }

    /// Removes devices for good, with every login they sent (Owen,
    /// 2026-12-22). A login made by hand, and other devices', stay.
    pub fn remove(&mut self, ids: &BTreeSet<String>, ms: u64) -> bool {
        let mut any = false;
        for (id, k) in &mut self.keys {
            if ids.contains(id) && k.removed.is_none() {
                k.removed = Some(ms);
                any = true;
            }
        }
        if any {
            self.state_seq += 1;
            for site in self.sites.values_mut() {
                site.forget(|f| ids.contains(&f.key));
            }
        }
        any
    }

    /// The sites whose browser login does not match yet.
    pub fn todo(&self) -> Vec<(String, Todo)> {
        self.sites
            .iter()
            .filter_map(|(name, s)| Some((name.clone(), s.todo.clone()?)))
            .collect()
    }

    /// Every sealed file still needed.
    pub fn files(&self) -> BTreeSet<&String> {
        self.sites.values().flat_map(Site::files).collect()
    }
}
