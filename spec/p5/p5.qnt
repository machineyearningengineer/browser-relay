// -*- mode: Bluespec; -*-
/**
 * P5: login custody (docs/SEAM.md C2, D1 and D2). How a login jar moves from
 * the person's browser extension to the relay host, and how membership,
 * revoke, deletion, logout and the sync switch constrain it.
 *
 * Owner: lane S3. Version: 1. Change this model, spec/p5/README.md and the
 * drivers that replay it in the same pull request as any change to the
 * behaviour modelled here (SEAM.md, Formal models). The agent passkey's
 * one-assertion window is the second P5 model, passkey.qnt.
 *
 * Processes:
 *   devices  two extensions, each in one of the person's browsers. A device
 *            pairs with the relay host, signs every message with its device
 *            key and keeps an offline queue. Its key ID is kid(d, gen): a
 *            re-pairing is a new key (device key rotation).
 *   host     the relay host for one Identity: the sync switch and its strict
 *            lock, its sealing key generation, the site's epoch and
 *            selection, the stored jar and the browser's session for the
 *            site, the membership it has applied and the provider's
 *            revocation log position (C5).
 *   provider latch's Hub, or Relay's built-in provider: member grants and the
 *            revocation log. It never receives a jar: no frame to it carries
 *            one (the PMsg type below has no session field).
 *   site     the website: which session tokens it accepts now.
 *
 * Abstractions:
 *   - One site, with a checked-in recipe. A jar's `recipe` field is false
 *     when the extension used a recipe version the host does not have (or a
 *     site with none); the host must refuse it. With several sites the
 *     per-key sequence number is shared, so one site's frame can make
 *     another's older in-flight jar or select a replay: that costs only
 *     progress, because logouts and deletes do not depend on it.
 *   - A session is a token. A jar carries the token of the device browser's
 *     session; the host's browser holds a token; the site accepts the tokens
 *     in `valid`. A copy shares its token, so the site invalidating it
 *     (logout, rotation) invalidates every copy.
 *   - The revocation log sync of C5 is one atomic `pull`; P6 checks the
 *     paging protocol. `pull` also fetches the member grants, so a lost
 *     grant frame only delays admission. A heartbeat names the log's head
 *     when issued and counts from its issue time; the channel's welcome
 *     names the head when it connects; both as in P6. A member grant admits
 *     a key and a `device` revoke in the log removes it for good, so the log
 *     position the host has applied is the membership's removal fence.
 *   - Time is one counter (`now`) for every process. QMAX stands for the 24
 *     hour offline queue limit and TIMEOUT for C5's 15 seconds of silence.
 *   - Extension-to-host transport is a lossy, reordering set of signed
 *     frames, which may be delivered again (`replay`). The host's reply to a
 *     frame reaches the extension with the decision if it is online, or is
 *     lost (`decide(m, false)`); a lost reply means no retry. A contact (the
 *     extension reading the host's signed sync state) is atomic: the reply
 *     carries a state counter and an extension ignores one older than the
 *     last it applied (F1's obligation).
 *   - A device whose key the provider revoked is treated as lost: a copy of
 *     its key may send a jar with the fields its holder chooses
 *     (`fromCopy`): any session the site ever issued, any logout count, and the
 *     person's consent to replace. Until the host hears of the removal it is
 *     a member like any other, so such a jar can be imported within P1's
 *     bound (removalBound), and never after. The logout property speaks of
 *     honest frames only: a lost device may put back a session its person
 *     logged out of. Applying the removal deletes what it put there.
 *   - Member devices are honest: they follow the extension rules below.
 *     Every host-side rule holds whatever an extension does; the rules
 *     marked "extension" are F1's obligations, checked by the device
 *     invariants.
 *
 * Ghost fields (never compared with an implementation): a jar's `dels` (how
 * many deletions the host had made when it was exported), a session slot's
 * `del` copied from its jar, `seen`, `imports`, `heard`, `reordered`,
 * `loSeen`, `delHeard`, `selDel`, `checked`, and the flags
 * `loadedOff`, `clobbered`, `rolledBack`, `kept` and `loCleared`.
 *
 * Decisions this model makes where the prose was silent (SEAM.md records
 * them):
 *   - Sync messages are one-way, extension to host. The host never sends a
 *     jar anywhere; an extension learns the host's state (switch, sealing
 *     key, site epoch, membership) from the host's signed reply.
 *   - A device becomes a member only through pairing with the relay host and
 *     the provider's member grant for that key. Removal is a `device` revoke
 *     in the revocation log and is permanent for that key; a late grant
 *     never undoes it. Re-pairing makes a new key.
 *   - Applying a removal, from its revoke or from revocation sync, deletes
 *     every session the removed key sent: the stored jar, the browser's
 *     session and the previous copies (Owen, 2026-12-22, latch #95). It
 *     leaves a live sign-in and other devices' sessions, and holds while
 *     sync is off. A host that was offline deletes them when it catches up.
 *   - The host accepts a jar, select or delete only while it could admit an
 *     agent operation: provider channel up, revocation log synced, heartbeat
 *     fresh. So a removed device's jar is accepted at most TIMEOUT after the
 *     removal, however the channel behaves (P1's bound).
 *   - Every frame carries a per-key sequence number. The host keeps the
 *     highest it has seen from each key and refuses a jar or select not
 *     above it; an extension signs each send afresh.
 *   - Every frame carries the device's logout count, and the host stores it
 *     with a jar. A logout applies by that count, whatever its sequence
 *     number, its arrival order or the switch, from any key paired here,
 *     granted or not yet, removed or not; it raises that key's sequence
 *     number like any frame from a paired key: it deletes the stored jar,
 *     the browser session and an import in progress that came from that
 *     device with a lower count, and leaves a session from another device or
 *     a live sign-in. Extension: queued jars are dropped at logout.
 *   - A delete names the site epoch it was made under and applies by it,
 *     whatever its sequence number and the switch.
 *   - A jar names the host sealing key generation, the site epoch and the
 *     recipe version it was made under, and its export time. The host
 *     refuses a retired sealing key (it destroyed it at rotation), another
 *     site epoch, an unknown recipe and an export older than QMAX.
 *   - Deleting a site (on the host or from an extension) is a tombstone: the
 *     host bumps the site epoch, deletes the stored jar and a browser
 *     session that came from sync, and refuses the site until a member
 *     re-selects it under the new epoch. An extension that sees a new epoch
 *     at contact drops its queued jars and its selection.
 *   - Extension: a refused jar or select is not resent: the extension
 *     exports afresh, or the person selects again (at its next contact an
 *     extension whose select did not take shows the site unselected). A
 *     delete refused as busy or unavailable is queued again while the
 *     extension still knows that epoch. The extension decides from its own
 *     state and the reply. An extension that learns sync is off drops its
 *     queued jars and selects.
 *   - An import never replaces a valid browser session unless the jar says
 *     the person asked (`replace`). One import at a time per site; it is
 *     checked with the recipe's logged-in check, then committed or rolled
 *     back to the previous jar and session. Either way the previous copies
 *     are deleted. A restart, turning sync off or the lock mid-import rolls
 *     back at once.
 *   - `sync = off` refuses every jar and select; logouts and deletes still
 *     apply, because they only remove. The strict lock forces off and
 *     nothing in the model turns it back on.
 *
 * Checks (spec/p5/README.md): `quint test` runs every scenario below,
 * `quint run --invariant SAFETY` checks random traces, each observation must
 * be reached by a trace that also satisfies SAFETY, and `quint verify`
 * checks every trace of up to 3 steps from each bounded window. Bounded
 * checks prove nothing past their bounds. Liveness (a jar eventually
 * arrives, a partition heals) is not checked.
 */
module p5 {
  // Bounds.
  pure val DEVICES = Set(1, 2)
  pure val MAX_GEN = 2
  pure val MAX_HK = 2
  pure val MAX_DEL = 2
  pure val MAX_TIME = 7
  pure val TIMEOUT = 2
  pure val QMAX = 3
  pure val MAX_FAULTS = 4
  pure val NONE = -1
  pure val LONG_AGO = -100
  // A browser session the person made by signing in on the host.
  pure val LIVE = 9
  // The highest session token a lost device may replay.
  pure val MAX_TOK = 6

  // A device's key ID: re-pairing device d makes generation gen + 1.
  pure def kid(d: int, gen: int): int = d * 10 + gen
  pure val KIDS = Set(11, 12, 21, 22)

  // A frame from an extension to the relay host: jar, logout, select or
  // delete. epoch is the site epoch the extension knew and lo the device's
  // logout count. For a jar: hk the sealing key generation, recipe whether
  // the host has its recipe version, t its export time, tok the session
  // inside it and replace whether the person asked to replace a valid
  // session. dels and fromCopy (sent by a copy of a removed key) are ghost fields.
  type Msg = {
    kind: str, d: int, gen: int, seq: int, epoch: int, hk: int, recipe: bool,
    t: int, tok: int, replace: bool, dels: int, lo: int, fromCopy: bool,
  }

  // A frame from the provider: grant(k), revoke(n, k) or heartbeat(n, t).
  type PMsg = { kind: str, n: int, k: int, t: int }

  // A session: in the host's browser, or the stored jar. src is the device
  // whose jar it came from, LIVE, or 0 for none; gen the generation of the
  // key that sent it; lo the logout count its jar carried. del, fromCopy and id
  // (one per import) are ghost fields.
  type Slot = { tok: int, src: int, gen: int, del: int, lo: int, fromCopy: bool, id: int }
  pure val EMPTY: Slot = { tok: 0, src: 0, gen: 0, del: 0, lo: 0, fromCopy: false, id: 0 }

  type Device = {
    gen: int,
    // Holds a key it believes is paired. False once it learns of removal.
    paired: bool,
    removed: bool,
    online: bool,
    // The device browser's session token, 0 when signed out.
    tok: int,
    seq: int,
    selected: bool,
    // The host state it read at its last contact.
    contacted: bool,
    syncOn: bool,
    hk: int,
    epoch: int,
    queue: Set[Msg],
    logouts: int,
    // The sequence number of the last select it sent, 0 for none.
    selSeq: int,
  }

  type Host = {
    up: bool,
    syncOn: bool,
    locked: bool,
    hk: int,
    epoch: int,
    selected: bool,
    jar: Slot,
    brw: Slot,
    checking: bool,
    prevJar: Slot,
    prevBrw: Slot,
    // Keys that completed pairing here, keys the provider granted, keys
    // whose revoke the host applied.
    paired: Set[int],
    grants: Set[int],
    revoked: Set[int],
    // The highest sequence number and the highest logout count seen from
    // each key.
    lastSeq: int -> int,
    logouts: int -> int,
    // The last revocation entry applied, the highest position the welcome or
    // any provider frame named, and the newest counted heartbeat's issue
    // time.
    known: int,
    head: int,
    lastHb: int,
  }

  type Provider = {
    rev: int,
    log: int -> int,
    requested: Set[int],
    granted: Set[int],
    revokedSeq: int -> int,
    revokedAt: int -> int,
  }

  // An import: its key, time, export time, sealing key generations (jar and
  // host), whether the host had the recipe, whether the host was behind a
  // log position it had heard of, whether the provider had revoked the key,
  // whether the host had applied that revoke, and whether the site was
  // selected.
  type Imp = {
    k: int, at: int, t: int, hk: int, hostHk: int, recipe: bool, behind: bool, revoked: bool,
    revokedHere: bool, selected: bool, cur: bool,
  }

  // A select or delete the host took: its key, time, whether the provider
  // had granted the key, whether the host was behind, whether it had
  // applied the key's removal, and whether it could admit an agent
  // operation then (cur, also on an import).
  type Adm = { k: int, at: int, granted: bool, behind: bool, revokedHere: bool, cur: bool }

  type State = {
    dev: int -> Device,
    host: Host,
    provider: Provider,
    valid: Set[int],
    nextTok: int,
    now: int,
    toHost: Set[Msg],
    toHostP: Set[PMsg],
    // Every frame an extension sent, for replay.
    wire: Set[Msg],
    // Ghosts. The highest revocation log position the host has been told
    // of; deletions made; the highest logout count received from each
    // paired key; one past the newest epoch a member's delete was decided in;
    // the deletions made when the open selection was.
    seen: int,
    dels: int,
    loSeen: int -> int,
    delHeard: int,
    selDel: int,
    // Every jar that passed the logged-in check when committed.
    checked: Set[Slot],
    imports: Set[Imp],
    // Imports started, selects and deletes taken, and whether a logout
    // deleted a session it had no authority over.
    nImp: int,
    admits: Set[Adm],
    overreach: bool,
    // Whether applying a removal deleted a session its key never sent.
    overremoved: bool,
    // The highest sequence number of any frame decided from each paired
    // key, whatever its outcome, and whether a jar or select took effect at
    // or below it.
    heard: int -> int,
    reordered: bool,
    loadedOff: bool,
    clobbered: bool,
    rolledBack: bool,
    kept: bool,
    loCleared: bool,
    faults: int,
    budget: int,
  }

  // The step taken, for a driver that replays traces.
  type Act = { kind: str, d: int, arg: str, m: Msg, p: PMsg }

  pure val NOMSG: Msg = {
    kind: "", d: 0, gen: 0, seq: 0, epoch: 0, hk: 0, recipe: false,
    t: 0, tok: 0, replace: false, dels: 0, lo: 0, fromCopy: false,
  }
  pure val NOPMSG: PMsg = { kind: "", n: 0, k: 0, t: 0 }
  pure def mk(kind: str, d: int, arg: str): Act = { kind: kind, d: d, arg: arg, m: NOMSG, p: NOPMSG }
  pure def mkm(kind: str, m: Msg, arg: str): Act = { kind: kind, d: m.d, arg: arg, m: m, p: NOPMSG }
  pure def mkp(kind: str, p: PMsg): Act = { kind: kind, d: 0, arg: "", m: NOMSG, p: p }
  pure def max(a: int, b: int): int = if (a > b) a else b

  pure val DEV0: Device = {
    gen: 0, paired: false, removed: false, online: true, tok: 0, seq: 0, selected: false,
    contacted: false, syncOn: false, hk: 0, epoch: 0, queue: Set(), logouts: 0, selSeq: 0,
  }

  // Device 1 is paired, granted and has selected the site; device 2 has not
  // paired yet. Nobody is signed in.
  pure val INIT: State = {
    dev: Map(
      1 -> { ...DEV0, gen: 1, paired: true, selected: true, contacted: true, syncOn: true, hk: 1 },
      2 -> DEV0),
    host: {
      up: true, syncOn: true, locked: false, hk: 1, epoch: 0, selected: true,
      jar: EMPTY, brw: EMPTY, checking: false, prevJar: EMPTY, prevBrw: EMPTY,
      paired: Set(11), grants: Set(11), revoked: Set(),
      lastSeq: KIDS.mapBy(_ => 0),
      logouts: KIDS.mapBy(_ => 0),
      known: 0, head: 0, lastHb: 0,
    },
    provider: {
      rev: 0, log: Map(), requested: Set(11), granted: Set(11),
      revokedSeq: KIDS.mapBy(_ => NONE), revokedAt: KIDS.mapBy(_ => NONE),
    },
    valid: Set(),
    nextTok: 1,
    now: 0,
    toHost: Set(),
    toHostP: Set(),
    wire: Set(),
    seen: 0,
    dels: 0,
    loSeen: KIDS.mapBy(_ => 0),
    delHeard: 0,
    selDel: 0,
    checked: Set(),
    imports: Set(),
    nImp: 0,
    admits: Set(),
    overreach: false,
    overremoved: false,
    heard: KIDS.mapBy(_ => 0),
    reordered: false,
    loadedOff: false,
    clobbered: false,
    rolledBack: false,
    kept: false,
    loCleared: false,
    faults: 0,
    budget: MAX_FAULTS,
  }

  var s: State
  var act: Act

  // Helpers.

  val h = s.host
  val synced = h.known == h.head
  val fresh = s.now - h.lastHb <= TIMEOUT
  // The host could admit an agent operation now (C5), so it may judge
  // membership.
  val current = h.up and synced and fresh
  val canFault = s.faults < s.budget
  def isValid(tok: int): bool = tok != 0 and s.valid.contains(tok)
  def member(k: int): bool = h.paired.contains(k) and h.grants.contains(k) and not(h.revoked.contains(k))
  def setDev(d: int, dv: Device): int -> Device = s.dev.set(d, dv)

  action init = all { s' = INIT, act' = mk("init", 0, "") }
  // Scenarios script their faults, so they get a larger budget.
  action begin = all { s' = { ...INIT, budget: 10 }, act' = mk("init", 0, "") }

  // The site.

  // A browser signs in: the site issues a new session.
  pure def signIn(st: State): (State, int) =
    ({ ...st, valid: st.valid.union(Set(st.nextTok)), nextTok: st.nextTok + 1 }, st.nextTok)

  // Extensions.

  action login(d: int): bool =
    val dv = s.dev.get(d)
    val r = signIn(s)
    all {
      s' = { ...r._1, dev: setDev(d, { ...dv, tok: r._2 }) },
      act' = mk("login", d, ""),
    }

  // The site rotates the device's session: a new token, the old one dead
  // everywhere it was copied (concurrent session rotation).
  action deviceRotate(d: int): bool =
    val dv = s.dev.get(d)
    val r = signIn(s)
    all {
      isValid(dv.tok),
      s' = { ...r._1, valid: r._1.valid.exclude(Set(dv.tok)), dev: setDev(d, { ...dv, tok: r._2 }) },
      act' = mk("deviceRotate", d, ""),
    }

  // The person signs out in the device's browser. The site may or may not
  // end the session on its side. Extension: queue a logout and drop queued
  // jars, which hold the session just ended.
  action deviceLogout(d: int, serverSide: bool): bool =
    val dv = s.dev.get(d)
    val lo = dv.logouts + 1
    val m = { ...NOMSG, kind: "logout", d: d, gen: dv.gen, epoch: dv.epoch, lo: lo, dels: s.dels }
    all {
      dv.tok != 0,
      s' = { ...s,
        valid: if (serverSide) s.valid.exclude(Set(dv.tok)) else s.valid,
        dev: setDev(d, { ...dv, tok: 0, logouts: lo,
          queue: if (dv.paired and dv.contacted) dv.queue.filter(q => q.kind != "jar").union(Set(m)) else dv.queue }) },
      act' = mk("deviceLogout", d, if (serverSide) "server" else "local"),
    }

  // Extension: export the session into a jar sealed to the host key it
  // knows, under the site epoch it knows. The newest jar replaces a queued
  // one. `recipe` false stands for a recipe version the host lacks.
  action exportJar(d: int, replace: bool, recipe: bool): bool =
    val dv = s.dev.get(d)
    val m = { ...NOMSG, kind: "jar", d: d, gen: dv.gen, epoch: dv.epoch, hk: dv.hk, recipe: recipe,
      t: s.now, tok: dv.tok, replace: replace, dels: s.dels, lo: dv.logouts }
    all {
      dv.paired, dv.contacted, dv.syncOn, dv.selected, dv.tok != 0,
      s' = { ...s, dev: setDev(d, { ...dv, queue: dv.queue.filter(q => q.kind != "jar").union(Set(m)) }) },
      act' = mk("exportJar", d, if (replace) "replace" else if (recipe) "keep" else "unknown-recipe"),
    }

  // Extension: the person selects the site for sync on this device.
  action selectSite(d: int): bool =
    val dv = s.dev.get(d)
    val m = { ...NOMSG, kind: "select", d: d, gen: dv.gen, epoch: dv.epoch, dels: s.dels, lo: dv.logouts }
    all {
      dv.paired, dv.contacted, dv.syncOn, not(dv.selected),
      s' = { ...s, dev: setDev(d, { ...dv, selected: true, queue: dv.queue.union(Set(m)) }) },
      act' = mk("selectSite", d, ""),
    }

  // Extension: the person deletes the site from sync.
  action deleteFrom(d: int): bool =
    val dv = s.dev.get(d)
    val m = { ...NOMSG, kind: "delete", d: d, gen: dv.gen, epoch: dv.epoch, dels: s.dels, lo: dv.logouts }
    all {
      dv.paired, dv.contacted, dv.syncOn, dv.selected,
      s.dels < MAX_DEL,
      canFault,
      s' = faulted({ ...s, dev: setDev(d, { ...dv, selected: false,
        queue: dv.queue.filter(q => q.kind != "jar").union(Set(m)) }) }),
      act' = mk("deleteFrom", d, ""),
    }

  // Extension: sign a queued frame with the next sequence number and send it.
  // Extension: a jar older than QMAX is dropped, never sent.
  action send(d: int, m: Msg): bool =
    val dv = s.dev.get(d)
    val f = { ...m, seq: dv.seq + 1 }
    all {
      dv.online, dv.paired, dv.queue.contains(m),
      m.kind != "jar" or s.now - m.t <= QMAX,
      s' = { ...s,
        dev: setDev(d, { ...dv, seq: dv.seq + 1, queue: dv.queue.exclude(Set(m)),
          selSeq: if (m.kind == "select") dv.seq + 1 else dv.selSeq }),
        toHost: s.toHost.union(Set(f)),
        wire: s.wire.union(Set(f)) },
      act' = mkm("send", f, ""),
    }

  action dropOld(d: int, m: Msg): bool =
    val dv = s.dev.get(d)
    all {
      dv.queue.contains(m), m.kind == "jar", s.now - m.t > QMAX,
      s' = { ...s, dev: setDev(d, { ...dv, queue: dv.queue.exclude(Set(m)) }) },
      act' = mkm("dropOld", m, ""),
    }

  // Extension: apply the host's signed sync state, from a state read or
  // from any reply (each carries it). A removed device wipes its queue and
  // stops. Otherwise it learns the switch, the sealing key and the site
  // epoch; a new epoch means the site was deleted since, so it drops its
  // selection, as it does when the host shows the site unselected and its
  // select is neither queued nor in flight (the host's last sequence number
  // for the key is below the select's): its select was refused, and the
  // person selects again. It drops queued jars the host would refuse, and
  // queued jars and selects while sync is off.
  pure def learn(dv: Device, hh: Host, k: int): Device =
    val deleted = dv.contacted and hh.epoch != dv.epoch
    val pendingSel = dv.queue.exists(q => q.kind == "select") or dv.selSeq > hh.lastSeq.get(k)
    if (hh.revoked.contains(k)) { ...dv, paired: false, removed: true, selected: false, queue: Set() }
    else { ...dv, contacted: true, syncOn: hh.syncOn, hk: hh.hk, epoch: hh.epoch,
      selected: dv.selected and not(deleted) and hh.syncOn
        and (hh.selected or pendingSel),
      queue: if (deleted) dv.queue.filter(q => q.kind == "logout")
        else dv.queue.filter(q => q.kind == "logout" or q.kind == "delete"
          or (hh.syncOn and (q.kind == "select" or (q.hk == hh.hk and q.epoch == hh.epoch)))) }

  action contact(d: int): bool =
    val dv = s.dev.get(d)
    val k = kid(d, dv.gen)
    all {
      dv.online, dv.paired,
      s' = { ...s, dev: setDev(d, learn(dv, h, k)) },
      act' = mk("contact", d, if (h.revoked.contains(k)) "removed" else ""),
    }

  // Pairing (SPAKE2+, C1) with the relay host makes a new device key; the
  // host asks the provider to admit it.
  action pair(d: int): bool =
    val dv = s.dev.get(d)
    val k = kid(d, dv.gen + 1)
    all {
      not(dv.paired), dv.online, dv.gen < MAX_GEN,
      s' = { ...s,
        dev: setDev(d, { ...DEV0, gen: dv.gen + 1, paired: true, online: true, tok: dv.tok, logouts: dv.logouts }),
        host: { ...h, paired: h.paired.union(Set(k)) },
        provider: { ...s.provider, requested: s.provider.requested.union(Set(k)) } },
      act' = mk("pair", d, ""),
    }

  // The relay host.

  // Roll an unfinished import back to the previous jar and session, and
  // delete the copies. A previous session the site has since ended is not
  // restored: the person signs in live.
  def rollback(st: State): State =
    { ...st,
      host: { ...st.host, checking: false, jar: st.host.prevJar,
        brw: if (isValid(st.host.prevBrw.tok)) st.host.prevBrw else EMPTY,
        prevJar: EMPTY, prevBrw: EMPTY },
      rolledBack: true }

  def tombstone(st: State): State =
    { ...st,
      host: { ...st.host, epoch: st.host.epoch + 1, selected: false, jar: EMPTY,
        brw: if (DEVICES.contains(st.host.brw.src)) EMPTY else st.host.brw },
      dels: st.dels + 1 }

  // A session from device d, sent by its key of generation g or an earlier
  // one, made before its logout number lo.
  pure def loggedOut(x: Slot, d: int, g: int, lo: int): bool = x.src == d and x.gen <= g and x.lo < lo
  pure def clean(x: Slot, d: int, g: int, lo: int): Slot = if (loggedOut(x, d, g, lo)) EMPTY else x

  // Apply logout number lo from device d's key of generation g: delete the
  // device's sessions from before it that this key or an earlier one sent,
  // in the stored jar, the browser and the previous copies. A removed key
  // keeps no say over what its replacement sent. An import being checked
  // that was one of them then fails its check and rolls back to what is
  // left.
  def logout(st: State, d: int, g: int, lo: int): State =
    val hh = st.host
    { ...st,
      host: { ...hh, jar: clean(hh.jar, d, g, lo), brw: clean(hh.brw, d, g, lo),
        prevJar: clean(hh.prevJar, d, g, lo), prevBrw: clean(hh.prevBrw, d, g, lo) },
      loCleared: st.loCleared or loggedOut(hh.brw, d, g, lo) or loggedOut(hh.jar, d, g, lo) }

  // Ghost: a slot a logout from (d, g, lo) emptied without authority.
  pure def overreached(pre: Slot, post: Slot, d: int, g: int, lo: int): bool =
    pre != EMPTY and post == EMPTY and not(pre.src == d and pre.gen <= g and pre.lo < lo)

  // Apply the removal of the keys in `gone`: delete every session they sent,
  // in the stored jar, the browser and the previous copies. An import being
  // checked that was one of them then fails its check and rolls back to what
  // is left.
  pure def sentBy(x: Slot, ks: Set[int]): bool = DEVICES.contains(x.src) and ks.contains(kid(x.src, x.gen))
  pure def without(x: Slot, gone: Set[int]): Slot = if (sentBy(x, gone)) EMPTY else x
  pure def removeKeys(hh: Host, gone: Set[int]): Host =
    { ...hh, revoked: hh.revoked.union(gone), jar: without(hh.jar, gone), brw: without(hh.brw, gone),
      prevJar: without(hh.prevJar, gone), prevBrw: without(hh.prevBrw, gone) }
  // Ghost: a removal emptied a slot that no key in `gone` sent.
  pure def overremovedBy(pre: Host, post: Host, gone: Set[int]): bool = or {
    pre.jar != post.jar and not(sentBy(pre.jar, gone)), pre.brw != post.brw and not(sentBy(pre.brw, gone)),
    pre.prevJar != post.prevJar and not(sentBy(pre.prevJar, gone)),
    pre.prevBrw != post.prevBrw and not(sentBy(pre.prevBrw, gone)),
  }

  // Decide a frame from an extension. The order is the wire's precedence.
  // A logout needs only a key paired here, even one not yet granted or
  // already removed: it only deletes that device's own sessions. `replied`
  // is false when the reply is lost.
  action decide(m: Msg, replied: bool): bool =
    val k = kid(m.d, m.gen)
    val fresh2 = m.seq > h.lastSeq.get(k)
    val pairedHere = h.paired.contains(k)
    val outcome =
      if (not(pairedHere)) "unknown_key"
      else if (m.kind == "logout") "logout"
      else if (not(member(k))) "unknown_key"
      else if (m.kind != "delete" and not(fresh2)) "replay"
      else if (m.kind == "jar" and m.lo < h.logouts.get(k)) "replay"
      else if (m.kind != "delete" and not(h.syncOn)) "sync_off"
      else if (not(current)) "unavailable"
      else if (h.checking and m.kind != "select") "busy"
      else if (m.kind == "jar" and m.hk != h.hk) "stale_host_key"
      else if (m.kind == "jar" and not(m.recipe)) "unknown_recipe"
      else if (m.epoch != h.epoch) "stale_epoch"
      else if (m.kind == "select") "select"
      else if (m.kind == "delete") "delete"
      else if (not(h.selected)) "not_selected"
      else if (s.now - m.t > QMAX) "expired"
      else if (isValid(h.brw.tok) and not(m.replace)) "kept"
      else "import"
    val authed = member(k)
    // Extension: a delete refused for a reason that passes goes back in the
    // queue, unsigned, if the reply reaches the extension and it still knows
    // that epoch.
    val dv = s.dev.get(m.d)
    val retry = m.kind == "delete" and Set("busy", "unavailable").contains(outcome)
      and replied and dv.online and dv.paired and dv.gen == m.gen and dv.epoch == m.epoch
    // Ghosts: the highest sequence number decided from each paired key and
    // whether a jar or select took effect at or below it, the logouts and deletes
    // the host was given, and whether it was behind a log position it had
    // been told of.
    val ordered = outcome == "import" or outcome == "select"
    val behind = s.provider.log.keys().exists(n => n <= s.seen and not(h.revoked.contains(s.provider.log.get(n))))
    val st0 = { ...s,
      toHost: s.toHost.exclude(Set(m)),
      dev: if (retry) setDev(m.d, { ...dv, queue: dv.queue.union(Set({ ...m, seq: 0 })) }) else s.dev,
      host: { ...h, lastSeq: if (pairedHere) h.lastSeq.set(k, max(h.lastSeq.get(k), m.seq)) else h.lastSeq,
        logouts: if (m.kind == "logout" and pairedHere) h.logouts.set(k, max(h.logouts.get(k), m.lo))
          else h.logouts },
      heard: if (pairedHere) s.heard.set(k, max(s.heard.get(k), m.seq)) else s.heard,
      reordered: s.reordered or (ordered and m.seq <= s.heard.get(k)),
      loSeen: if (m.kind == "logout" and pairedHere) s.loSeen.set(k, max(s.loSeen.get(k), m.lo)) else s.loSeen,
      delHeard: if (authed and m.kind == "delete" and not(Set("busy", "unavailable").contains(outcome)))
        max(s.delHeard, m.epoch + 1) else s.delHeard,
      kept: s.kept or outcome == "kept" }
    val h0 = st0.host
    val slot = { tok: m.tok, src: m.d, gen: m.gen, del: m.dels, lo: m.lo, fromCopy: m.fromCopy, id: s.nImp + 1 }
    val adm = { k: k, at: s.now, granted: s.provider.granted.contains(k), behind: behind,
      revokedHere: h.revoked.contains(k), cur: current }
    val st1 =
      if (outcome == "import") { ...st0, nImp: s.nImp + 1,
        host: { ...h0, checking: true, prevJar: h0.jar, prevBrw: h0.brw, jar: slot, brw: slot },
        imports: st0.imports.union(Set({ k: k, at: s.now, t: m.t, hk: m.hk, hostHk: h.hk,
          recipe: m.recipe, behind: behind, revoked: s.provider.revokedSeq.get(k) != NONE,
          revokedHere: h.revoked.contains(k), selected: h.selected, cur: current })),
        loadedOff: st0.loadedOff or not(h.syncOn),
        clobbered: st0.clobbered or (isValid(h.brw.tok) and not(m.replace)) }
      else if (outcome == "logout")
        val lst = logout(st0, m.d, m.gen, m.lo)
        val lh = lst.host
        { ...lst, overreach: lst.overreach
          or overreached(h0.jar, lh.jar, m.d, m.gen, m.lo) or overreached(h0.brw, lh.brw, m.d, m.gen, m.lo)
          or overreached(h0.prevJar, lh.prevJar, m.d, m.gen, m.lo)
          or overreached(h0.prevBrw, lh.prevBrw, m.d, m.gen, m.lo) }
      else if (outcome == "select") { ...st0, host: { ...h0, selected: true }, selDel: m.dels,
        admits: st0.admits.union(Set(adm)), loadedOff: st0.loadedOff or not(h.syncOn) }
      else if (outcome == "delete") { ...tombstone(st0), admits: st0.admits.union(Set(adm)) }
      else st0
    // Extension: the host's signed reply carries its sync state, which the
    // extension applies as at a state read (a sync_off reply turns its
    // switch off at once). A reply to a frame from a copy of the key goes to that copy.
    val dv1 = st1.dev.get(m.d)
    val st2 =
      if (replied and pairedHere and not(m.fromCopy) and dv1.online and dv1.paired and dv1.gen == m.gen)
        { ...st1, dev: st1.dev.set(m.d, learn(dv1, st1.host, k)) }
      else st1
    all {
      s.toHost.contains(m),
      replied or canFault,
      s' = if (replied) st2 else faulted(st1),
      act' = mkm(if (replied) "receive" else "receiveNoReply", m, outcome),
    }

  action receive(m: Msg): bool = decide(m, true)

  // The recipe's logged-in check after an import: commit, or roll back.
  // Either way the previous copies are deleted.
  action check: bool =
    val ok = isValid(h.brw.tok)
    all {
      h.checking,
      s' = if (ok) { ...s, host: { ...h, checking: false, prevJar: EMPTY, prevBrw: EMPTY },
          checked: if (isValid(h.brw.tok) and h.brw == h.jar) s.checked.union(Set(h.jar)) else s.checked,
          loadedOff: s.loadedOff or not(h.syncOn) }
        else rollback(s),
      act' = mk("check", 0, if (ok) "commit" else "rollback"),
    }

  // Load the stored jar when the browser has lost the session (C4: a missing
  // login loads a synced jar first). Only while sync is on, and only a jar
  // the site still accepts.
  action restore: bool = all {
    h.syncOn,
    not(h.checking),
    not(isValid(h.brw.tok)),
    DEVICES.contains(h.jar.src),
    isValid(h.jar.tok),
    s' = { ...s, host: { ...h, brw: h.jar }, loadedOff: s.loadedOff or not(h.syncOn),
      clobbered: s.clobbered or isValid(h.brw.tok) },
    act' = mk("restore", 0, ""),
  }

  // The host's browser loses the session without the site ending it: its
  // profile is reset, or it drops the cookies.
  action loseSession: bool = all {
    not(h.checking),
    h.brw != EMPTY,
    s' = { ...s, host: { ...h, brw: EMPTY } },
    act' = mk("loseSession", 0, ""),
  }

  // The person signs in on the host through the viewer.
  action liveSignIn: bool =
    val r = signIn(s)
    all {
      not(h.checking),
      not(isValid(h.brw.tok)),
      s' = { ...r._1, host: { ...h, brw: { ...EMPTY, tok: r._2, src: LIVE } } },
      act' = mk("liveSignIn", 0, ""),
    }

  // The site rotates the host browser's session (concurrent session
  // rotation). The stored jar keeps the old bytes.
  action hostRotate: bool =
    val r = signIn(s)
    all {
      not(h.checking),
      isValid(h.brw.tok),
      s' = { ...r._1, valid: r._1.valid.exclude(Set(h.brw.tok)), host: { ...h, brw: { ...h.brw, tok: r._2 } } },
      act' = mk("hostRotate", 0, ""),
    }

  // Signing out at the site from the host's browser (the agent or a person
  // clicks sign out). Cutting the agent (C5) is not this: it leaves the
  // session and the stored jar alone, so it is not a step here.
  action hostSignOut: bool = all {
    not(h.checking),
    isValid(h.brw.tok),
    s' = { ...s, valid: s.valid.exclude(Set(h.brw.tok)), host: { ...h, brw: EMPTY } },
    act' = mk("hostSignOut", 0, ""),
  }

  // The person deletes the site on the host: a tombstone.
  action deleteSite: bool = all {
    not(h.checking),
    s.dels < MAX_DEL,
    canFault,
      s' = faulted(tombstone(s)),
    act' = mk("deleteSite", 0, ""),
  }

  // The person turns sync on or off. Nothing turns it on under the lock.
  // Turning it off mid-import rolls the import back.
  action setSync(on: bool): bool =
    val st = if (not(on) and h.checking) rollback(s) else s
    all {
      on implies not(h.locked),
      canFault,
      s' = faulted({ ...st, host: { ...st.host, syncOn: on } }),
      act' = mk("setSync", 0, if (on) "on" else "off"),
    }

  // A strict install locks sync off.
  action lock: bool =
    val undone = if (h.checking) rollback(s) else s
    all {
      canFault,
      s' = faulted({ ...undone, host: { ...undone.host, locked: true, syncOn: false } }),
      act' = mk("lock", 0, ""),
    }

  // A new sealing key; the old private key is destroyed.
  action rotateHostKey: bool = all {
    h.hk < MAX_HK,
    canFault,
      s' = faulted({ ...s, host: { ...h, hk: h.hk + 1 } }),
    act' = mk("rotateHostKey", 0, ""),
  }

  // Provider frames. Revokes and heartbeats as in P6: a heartbeat naming a
  // position behind the head is old and ignored; one past what the host has
  // applied raises the head; otherwise it counts from its issue time.
  action hostProvider(p: PMsg): bool =
    val h1 =
      if (p.kind == "grant") { ...h, grants: if (h.revoked.contains(p.k)) h.grants else h.grants.union(Set(p.k)) }
      else if (p.kind == "revoke")
        (if (p.n == h.known + 1) { ...removeKeys(h, Set(p.k)), known: p.n, head: max(h.head, p.n) }
         else { ...h, head: max(h.head, p.n) })
      else if (p.n < h.head) h
      else if (p.n > h.known) { ...h, head: p.n }
      else { ...h, lastHb: max(h.lastHb, p.t) }
    all {
      s.toHostP.contains(p),
      h.up,
      s' = { ...s, host: h1, toHostP: s.toHostP.exclude(Set(p)), seen: max(s.seen, p.n),
        overremoved: s.overremoved or overremovedBy(h, h1, Set(p.k)) },
      act' = mkp("hostProvider", p),
    }

  // Revocation sync (C5), as one step; it also fetches the member grants. A
  // removal it brings deletes that key's sessions, as its revoke does.
  action pull: bool =
    val p = s.provider
    val gone = p.log.keys().filter(i => i > h.known).map(i => p.log.get(i))
    val h1 = removeKeys(h, gone)
    all {
      h.up,
      h.known < p.rev or h.known < h.head or not(p.granted.subseteq(h.grants)),
      s' = { ...s, host: { ...h1, grants: h.grants.union(p.granted),
        known: p.rev, head: max(h.head, p.rev) }, seen: max(s.seen, p.rev),
        overremoved: s.overremoved or overremovedBy(h, h1, gone) },
      act' = mk("pull", 0, ""),
    }

  // The provider.

  action grant(k: int): bool = all {
    s.provider.requested.contains(k),
    not(s.provider.granted.contains(k)),
    s' = { ...s,
      provider: { ...s.provider, granted: s.provider.granted.union(Set(k)) },
      toHostP: s.toHostP.union(Set({ kind: "grant", n: 0, k: k, t: s.now })) },
    act' = mk("grant", k, ""),
  }

  // The person removes device d (its current key) in latch.
  action removeDevice(d: int): bool =
    val p = s.provider
    val k = kid(d, s.dev.get(d).gen)
    val n = p.rev + 1
    all {
      KIDS.contains(k),
      p.granted.contains(k),
      p.revokedSeq.get(k) == NONE,
      canFault,
      s' = faulted({ ...s,
        provider: { ...p, rev: n, log: p.log.put(n, k),
          revokedSeq: p.revokedSeq.set(k, n), revokedAt: p.revokedAt.set(k, s.now) },
        toHostP: s.toHostP.union(Set({ kind: "revoke", n: n, k: k, t: s.now })) }),
      act' = mk("removeDevice", d, ""),
    }

  action heartbeat: bool = all {
    s' = { ...s, toHostP: s.toHostP.union(Set({ kind: "heartbeat", n: s.provider.rev, k: 0, t: s.now })) },
    act' = mk("heartbeat", 0, ""),
  }

  // A lost device sends, with a key of generation g that latch has
  // removed (its current key or an earlier one), a frame with the fields
  // its holder chooses: a jar with a session it holds (any the site ever
  // issued, tok > 0) or a new one for its own account (tok 0), any logout
  // count and the consent to replace; or a logout with any count. Its
  // sequence number is the next the host would take.
  action lostKey(d: int, g: int, isLogout: bool, tok: int, lo: int, replace: bool): bool =
    val dv = s.dev.get(d)
    val k = kid(d, g)
    val cur = g == dv.gen
    val seq = (if (cur) max(dv.seq, h.lastSeq.get(k)) else h.lastSeq.get(k)) + 1
    val r = if (tok == 0 and not(isLogout)) signIn(s) else (s, tok)
    val m = { ...NOMSG, kind: if (isLogout) "logout" else "jar", d: d, gen: g, seq: seq, epoch: h.epoch,
      hk: h.hk, recipe: true, t: s.now, tok: if (isLogout) 0 else r._2, replace: replace, dels: s.dels,
      lo: lo, fromCopy: true }
    all {
      1 <= g, g <= dv.gen,
      s.provider.revokedSeq.get(k) != NONE,
      tok < s.nextTok,
      canFault,
      s' = faulted({ ...r._1, dev: if (cur) setDev(d, { ...dv, seq: seq }) else s.dev,
        toHost: s.toHost.union(Set(m)) }),
      act' = mkm(if (isLogout) "lostKeyLogout" else "lostKeyJar", m, ""),
    }

  action lostKeyJar(d: int): bool = lostKey(d, s.dev.get(d).gen, false, 0, s.dev.get(d).logouts, true)

  // Environment.

  action tick: bool = all {
    s.now < MAX_TIME,
    s' = { ...s, now: s.now + 1 },
    act' = mk("tick", 0, ""),
  }

  action goOnline(d: int): bool = all {
    not(s.dev.get(d).online),
    s' = { ...s, dev: setDev(d, { ...s.dev.get(d), online: true }) },
    act' = mk("goOnline", d, ""),
  }

  // The provider channel's handshake: its welcome names the provider's
  // newest revocation log position (C5), as in P6.
  action connect: bool = all {
    not(h.up),
    s' = { ...s, host: { ...h, up: true, head: max(h.head, s.provider.rev) }, seen: max(s.seen, s.provider.rev) },
    act' = mk("connect", 0, ""),
  }

  // Faults, bounded by the budget.
  def faulted(st: State): State = { ...st, faults: st.faults + 1 }

  action goOffline(d: int): bool = all {
    canFault,
    s.dev.get(d).online,
      s' = faulted({ ...s, dev: setDev(d, { ...s.dev.get(d), online: false }) }),
    act' = mk("goOffline", d, ""),
  }

  action disconnect: bool = all {
    canFault,
    h.up,
      s' = faulted({ ...s, host: { ...h, up: false }, toHostP: Set() }),
    act' = mk("disconnect", 0, ""),
  }

  action drop(m: Msg): bool = all {
    canFault,
    s.toHost.contains(m),
      s' = faulted({ ...s, toHost: s.toHost.exclude(Set(m)) }),
    act' = mkm("drop", m, ""),
  }

  action dropProvider(p: PMsg): bool = all {
    canFault,
    s.toHostP.contains(p),
      s' = faulted({ ...s, toHostP: s.toHostP.exclude(Set(p)) }),
    act' = mkp("dropProvider", p),
  }

  action replay(m: Msg): bool = all {
    canFault,
    s.wire.contains(m),
    not(s.toHost.contains(m)),
      s' = faulted({ ...s, toHost: s.toHost.union(Set(m)) }),
    act' = mkm("replay", m, ""),
  }

  // The relay host restarts: an unfinished import rolls back, the provider
  // channel drops and freshness starts again.
  action hostRestart: bool =
    val st = if (h.checking) rollback(s) else s
    all {
      canFault,
      s' = faulted({ ...st, host: { ...st.host, up: false, lastHb: LONG_AGO }, toHostP: Set() }),
      act' = mk("hostRestart", 0, ""),
    }

  // Steps, for device d and everything else. Progress is listed several
  // times: the simulator picks among enabled branches, so this weights traces
  // toward finishing transfers.
  action progress(d: int): bool = {
    nondet yes = Set(true, false).oneOf()
    nondet yes2 = Set(true, false).oneOf()
    any {
      login(d), exportJar(d, yes, yes2 or yes), contact(d), check,
      all { s.dev.get(d).queue != Set(), nondet m = s.dev.get(d).queue.oneOf() send(d, m) },
      all { s.toHost != Set(), nondet m = s.toHost.oneOf() receive(m) },
      all { s.toHostP != Set(), nondet p = s.toHostP.oneOf() hostProvider(p) },
      heartbeat, pull,
    }
  }

  action background(d: int): bool = {
    nondet yes = Set(true, false).oneOf()
    nondet k = KIDS.oneOf()
    any {
      deviceLogout(d, yes), deviceRotate(d), selectSite(d), pair(d), grant(k), goOnline(d), connect,
      restore, loseSession, liveSignIn, hostRotate, hostSignOut, tick,
      all { s.dev.get(d).queue != Set(), nondet m = s.dev.get(d).queue.oneOf() dropOld(d, m) },
    }
  }

  action fault(d: int): bool = {
    nondet yes = Set(true, false).oneOf()
    any {
      goOffline(d), disconnect, hostRestart,
      all { s.toHost != Set(), nondet m = s.toHost.oneOf() drop(m) },
      all { s.toHostP != Set(), nondet p = s.toHostP.oneOf() dropProvider(p) },
      all { s.wire != Set(), nondet m = s.wire.oneOf() replay(m) },
      // Person, provider and lost-key steps that end things count against
      // the budget too, or random traces spend themselves on them.
      removeDevice(d),
      deleteSite,
      deleteFrom(d),
      rotateHostKey,
      setSync(yes),
      lock,
      { nondet g = 1.to(MAX_GEN).oneOf() nondet lg = Set(true, false).oneOf()
        nondet tok = 0.to(MAX_TOK).oneOf() nondet lo = 0.to(MAX_GEN).oneOf() lostKey(d, g, lg, tok, lo, yes) },
      all { s.toHost != Set(), nondet m = s.toHost.oneOf() decide(m, false) },
    }
  }

  action step = {
    nondet d = DEVICES.oneOf()
    any { progress(d), progress(d), progress(d), progress(d), background(d), background(d), fault(d) }
  }

  // The bounded windows' step: every branch of `step` with the device fixed
  // to the window's, so Apalache explores 3 steps in minutes rather than
  // hours (spec/p5/README.md, Bounded checks).
  action windowStep(d: int): bool = any { progress(d), background(d), fault(d) }
  action stepDevice1 = windowStep(1)
  action stepDevice2 = windowStep(2)

  // Safety.

  // Pairing: the host imports only from a key the provider granted.
  val grantedOnly = s.imports.forall(i => s.provider.granted.contains(i.k))

  // Device removal: a jar from a removed key is imported at most TIMEOUT
  // after the removal, however the channel behaves (P1's bound) ...
  val removalBound = s.imports.forall(i =>
    s.provider.revokedAt.get(i.k) == NONE or i.at - s.provider.revokedAt.get(i.k) <= TIMEOUT)
  // ... and nothing is imported while the host has been told of a log
  // position (by the welcome or any provider frame) whose removal it has not
  // applied, whichever key that removal names.
  // and never from a key whose removal the host has applied.
  // Nor while the host could not admit an agent operation (C5).
  val removalHeard = s.imports.forall(i => not(i.behind) and not(i.revokedHere) and i.cur)

  // Replay: a jar or select takes effect only with a sequence number above
  // every frame the host has decided from that key, refused or not, so
  // each takes effect once and a key's in the order it sent them. (Logouts
  // and deletes apply by count and epoch.)
  val noReplay = not(s.reordered)

  // Key rotation: a jar is opened only with the sealing key current at
  // import; a retired key is gone.
  val currentKey = s.imports.forall(i => i.hk == i.hostHk)

  // Stale offline copies: nothing older than the queue limit is imported,
  // and only a recipe the host has.
  val importFresh = s.imports.forall(i => i.at - i.t <= QMAX)
  val recipeOnly = s.imports.forall(i => i.recipe)

  // Deletion tombstones: no session made before a deletion survives it or is
  // imported after it, and only a select made after the last deletion
  // re-opens the site.
  // A member's delete, once decided, has moved the site past its epoch,
  // however it was ordered against the device's other frames.
  def afterDeletions(x: Slot): bool = DEVICES.contains(x.src) implies x.del == s.dels
  val noDeletedSession = and {
    afterDeletions(h.jar), afterDeletions(h.brw), afterDeletions(h.prevJar), afterDeletions(h.prevBrw),
  }
  val deletionHolds = h.selected implies s.selDel == s.dels
  // Nothing is imported into a site no member has selected ...
  val selectedOnly = s.imports.forall(i => i.selected)
  // ... and a select or delete counts only from a key the provider granted,
  // within P1's bound of its removal, never while the host is behind a log
  // position it has heard of or after it applied the removal.
  val memberFrames = s.admits.forall(a =>
    a.granted and not(a.behind) and not(a.revokedHere) and a.cur
      and (s.provider.revokedAt.get(a.k) == NONE or a.at - s.provider.revokedAt.get(a.k) <= TIMEOUT))
  val deleteHeard = h.epoch >= s.delHeard

  // Logout propagation: once the host has a logout from a device's key, it
  // holds no session made before it that the device sent with that key or
  // an earlier one, in any copy, however the logout was ordered against the
  // device's other frames ...
  def afterLogouts(x: Slot): bool = (DEVICES.contains(x.src) and not(x.fromCopy)) implies
    KIDS.forall(k => (k / 10 == x.src and k % 10 >= x.gen) implies x.lo >= s.loSeen.get(k))
  val noLoggedOutSession = and {
    afterLogouts(h.jar), afterLogouts(h.brw), afterLogouts(h.prevJar), afterLogouts(h.prevBrw),
  }
  // ... and a logout deletes nothing else: not another device's session, a
  // later one, or one a newer key of the device sent.
  val logoutOwnKeys = not(s.overreach)

  // Device removal, continued: a host that has applied a log position holds
  // no session sent by a key removed at or before it, in any copy, whether a
  // person's extension or a copy of the key sent it (read from the
  // provider's log, not the host's own record) ...
  val removedKeys = s.provider.log.keys().filter(n => n <= h.known).map(n => s.provider.log.get(n))
  val removedGone = Set(h.jar, h.brw, h.prevJar, h.prevBrw).forall(x => not(sentBy(x, removedKeys)))
  // ... and applying a removal deletes nothing else.
  val removalOwnKeys = not(s.overremoved)

  // Concurrent session rotation and atomic replace: an import never replaces
  // a valid session unless a member's frame says the person asked (a lost
  // device is a member until the host hears of its removal: removalBound),
  // outside an import the stored jar is one that passed the logged-in check
  // when it was committed (or none), and no previous copy outlives its
  // import.
  val validKept = not(s.clobbered)
  val storedChecked = not(h.checking) implies (h.jar == EMPTY or s.checked.contains(h.jar))
  val backupsCleared = not(h.checking) implies (h.prevJar == EMPTY and h.prevBrw == EMPTY)

  // The strict switch: nothing is imported, committed, restored or selected
  // while sync is off, no import is in progress then, and the lock keeps it
  // off.
  val offNoLoad = not(s.loadedOff) and (not(h.syncOn) implies not(h.checking))
  val lockHolds = h.locked implies not(h.syncOn)

  // Offline devices (extension rules): a device that learned sync is off
  // queues no jar or select, and a device that learned of its removal holds
  // nothing.
  val offQueueEmpty = DEVICES.forall(d =>
    val dv = s.dev.get(d)
    (dv.contacted and not(dv.syncOn)) implies dv.queue.forall(q => q.kind == "logout" or q.kind == "delete"))
  val removedWiped = DEVICES.forall(d =>
    val dv = s.dev.get(d)
    dv.removed implies (dv.queue == Set() and not(dv.selected)))

  // Each decision took effect in the state the step left, whether or not its
  // reply arrived: the outcome the host reports (the step's label, which a
  // driver compares with the reply) and the host's state agree.
  val decided = act.kind == "receive" or act.kind == "receiveNoReply"
  val effectsApplied = decided implies (
    if (act.arg == "logout")
      s.loSeen.get(kid(act.m.d, act.m.gen)) >= act.m.lo
        and Set(h.jar, h.brw, h.prevJar, h.prevBrw).forall(x =>
          not(x.src == act.m.d and x.gen <= act.m.gen and x.lo < act.m.lo))
    else if (act.arg == "delete") h.epoch > act.m.epoch and not(h.selected)
    else if (act.arg == "select") h.selected
    else if (act.arg == "import") h.checking and h.jar.id == s.nImp and h.jar.tok == act.m.tok and h.brw == h.jar
    else true)

  val SAFETY = and {
    grantedOnly, removalBound, removalHeard, noReplay, currentKey, importFresh,
    recipeOnly, noDeletedSession, deletionHolds, selectedOnly, memberFrames, deleteHeard, noLoggedOutSession,
    logoutOwnKeys, removedGone, removalOwnKeys, validKept, storedChecked, backupsCleared, offNoLoad, lockHolds, offQueueEmpty, removedWiped,
    effectsApplied,
  }

  // Observations. Each is a state SAFETY constrains; CI fails unless some
  // random trace reaches each one under SAFETY.
  val imported = s.imports != Set() and not(h.checking) and DEVICES.contains(h.jar.src)
  val rolledBack = s.rolledBack
  val keptValid = s.kept
  val importAfterRemoval = s.imports.exists(i => i.revoked)
  // A re-paired key (device key rotation) admitted while the old one is
  // revoked. An import from it is deeper than random runs reach; repairTest
  // covers that.
  val secondKey = DEVICES.exists(d => member(kid(d, 2)) and h.revoked.contains(kid(d, 1)))
  val reselected = s.dels > 0 and h.selected
  val logoutCleared = s.loCleared
  val rotatedImport = s.imports.exists(i => i.hk == 2)
  // The host applied the removal of a key that had committed an import, and
  // nothing synced is left. removalTest reaches it; CI's list of observations
  // does not have it.
  val removalCleared = s.checked.exists(x => sentBy(x, h.revoked)) and h.jar == EMPTY and h.brw == EMPTY

  pure def jarOf(d: int, gen: int, seq: int, epoch: int, hk: int, t: int, tok: int, replace: bool, dels: int, lo: int): Msg =
    { ...NOMSG, kind: "jar", d: d, gen: gen, seq: seq, epoch: epoch, hk: hk, recipe: true, t: t, tok: tok,
      replace: replace, dels: dels, lo: lo }
  pure def logoutOf(d: int, gen: int, seq: int, epoch: int, lo: int, dels: int): Msg =
    { ...NOMSG, kind: "logout", d: d, gen: gen, seq: seq, epoch: epoch, lo: lo, dels: dels }
  pure def selectOf(d: int, gen: int, seq: int, epoch: int, dels: int): Msg =
    { ...NOMSG, kind: "select", d: d, gen: gen, seq: seq, epoch: epoch, dels: dels }

  // Bounded windows. Each starts from a state a scenario below reaches, next
  // to a race, and `quint verify` checks SAFETY over every trace of up to 3
  // steps from it (spec/p5/README.md, Bounded checks).

  // Device 1 is signed in as token 1, and its jar was imported and committed
  // at time 0.
  pure val SLOT1: Slot = { ...EMPTY, tok: 1, src: 1, gen: 1, id: 1 }
  pure val SYNCED: State = { ...INIT,
    valid: Set(1), nextTok: 2,
    dev: INIT.dev.set(1, { ...INIT.dev.get(1), tok: 1, seq: 1 }),
    host: { ...INIT.host,
      jar: SLOT1, brw: SLOT1,
      lastSeq: INIT.host.lastSeq.set(11, 1) },
    imports: Set({ k: 11, at: 0, t: 0, hk: 1, hostHk: 1, recipe: true, behind: false, revoked: false,
      revokedHere: false, selected: true, cur: true }),
    checked: Set(SLOT1),
    nImp: 1,
    heard: INIT.heard.set(11, 1),
    wire: Set({ ...NOMSG, kind: "jar", d: 1, gen: 1, seq: 1, hk: 1, recipe: true, tok: 1 }) }

  // Window 1 (removal, past the timeout): at time 1 latch removed device 1
  // and the revoke was dropped. Two heartbeats are still on the wire: one
  // issued at time 0, before the removal, and one issued at time 1 that names
  // it. At time 3 the lost device's jar for its holder's session is on
  // the wire; the host's newest counted heartbeat is from time 0.
  pure val REVOKE1: PMsg = { kind: "revoke", n: 1, k: 11, t: 1 }
  pure val REMOVAL: State = { ...SYNCED, now: 3, faults: 3,
    valid: Set(1, 2), nextTok: 3,
    dev: SYNCED.dev.set(1, { ...SYNCED.dev.get(1), seq: 2 }),
    provider: { ...SYNCED.provider, rev: 1, log: Map(1 -> 11),
      revokedSeq: SYNCED.provider.revokedSeq.set(11, 1), revokedAt: SYNCED.provider.revokedAt.set(11, 1) },
    toHost: Set({ ...jarOf(1, 1, 2, 0, 1, 3, 2, true, 0, 0), fromCopy: true }),
    toHostP: Set({ kind: "heartbeat", n: 0, k: 0, t: 0 }, { kind: "heartbeat", n: 1, k: 0, t: 1 }) }
  action initRemoval = all { s' = REMOVAL, act' = mk("init", 0, "removal") }

  // Window 2 (logout during an import): device 1's second jar (token 2) is
  // being checked. The person then signed out on device 1 without the site
  // ending the session; that logout is queued on the device, and the first
  // jar is replayed on the wire.
  pure val IMPORTING: State = { ...SYNCED, faults: 1,
    valid: Set(1, 2), nextTok: 3,
    dev: SYNCED.dev.set(1, { ...SYNCED.dev.get(1), tok: 0, seq: 2, logouts: 1,
      queue: Set(logoutOf(1, 1, 0, 0, 1, 0)) }),
    host: { ...SYNCED.host, checking: true,
      prevJar: SYNCED.host.jar, prevBrw: SYNCED.host.brw,
      jar: { ...SLOT1, tok: 2, id: 2 }, brw: { ...SLOT1, tok: 2, id: 2 },
      lastSeq: SYNCED.host.lastSeq.set(11, 2) },
    nImp: 2,
    imports: SYNCED.imports.union(Set({ k: 11, at: 0, t: 0, hk: 1, hostHk: 1, recipe: true, behind: false,
      revoked: false, revokedHere: false, selected: true, cur: true })),
    heard: SYNCED.heard.set(11, 2),
    wire: SYNCED.wire.union(Set(jarOf(1, 1, 2, 0, 1, 0, 2, true, 0, 0))),
    toHost: Set(jarOf(1, 1, 1, 0, 1, 0, 1, false, 0, 0)) }
  action initImporting = all { s' = IMPORTING, act' = mk("init", 0, "importing") }

  // Window 3 (stale offline copy): device 2 paired, selected the site,
  // signed in as token 2 and went offline with its jar queued under epoch 0.
  // The person then deleted the site on the host, and device 1 re-selected
  // it under epoch 1; that select is on the wire. Device 2 is back online
  // and has not read the host's state yet.
  pure val SELECT2: Msg = selectOf(2, 1, 1, 0, 0)
  pure val SELECT1: Msg = selectOf(1, 1, 2, 1, 1)
  pure val STALE: State = { ...SYNCED, now: 1, faults: 2, dels: 1,
    valid: Set(1, 2), nextTok: 3,
    dev: SYNCED.dev
      .set(1, { ...SYNCED.dev.get(1), epoch: 1, seq: 2, selSeq: 2 })
      .set(2, { ...DEV0, gen: 1, paired: true, online: true, tok: 2, seq: 1, selSeq: 1, selected: true, contacted: true,
        syncOn: true, hk: 1, queue: Set(jarOf(2, 1, 0, 0, 1, 0, 2, false, 0, 0)) }),
    host: { ...SYNCED.host, epoch: 1, selected: false, jar: EMPTY, brw: EMPTY,
      paired: Set(11, 21), grants: Set(11, 21), lastSeq: SYNCED.host.lastSeq.set(21, 1) },
    provider: { ...SYNCED.provider, requested: Set(11, 21), granted: Set(11, 21) },
    admits: Set({ k: 21, at: 0, granted: true, behind: false, revokedHere: false, cur: true }),
    heard: SYNCED.heard.set(21, 1),
    toHost: Set(SELECT1),
    wire: SYNCED.wire.union(Set(SELECT1, SELECT2)) }
  action initStale = all { s' = STALE, act' = mk("init", 0, "stale") }

  // Scenarios.

  // The one queued frame of device d.
  def queued(d: int): Msg = s.dev.get(d).queue.fold(NOMSG, (a, q) => q)
  // The one frame on the wire to the host.
  val inflight: Msg = s.toHost.fold(NOMSG, (a, q) => q)
  val inflightP: PMsg = s.toHostP.fold(NOPMSG, (a, q) => q)

  // Send device d's queued frame and have the host decide it.
  action deliver(d: int): bool = send(d, queued(d)).then(receive(inflight))
  // Device 1 signs in and its jar is imported and committed.
  action syncOne = login(1).then(exportJar(1, false, true)).then(deliver(1)).then(check)

  run syncTest =
    begin.then(syncOne)
      .expect(h.jar.tok == 1 and h.brw.src == 1 and not(h.checking) and SAFETY)

  run syncedWindowReachedTest =
    init.then(syncOne).expect(s == SYNCED and SAFETY)

  // A jar never replaces a valid session unless the person asked.
  run keepValidTest =
    begin.then(syncOne).then(deviceRotate(1))
      .expect(not(isValid(1)) and not(isValid(h.brw.tok)))
      .then(liveSignIn)
      .then(exportJar(1, false, true)).then(deliver(1))
      .expect(act.arg == "kept" and h.brw.src == LIVE and SAFETY)
      .then(exportJar(1, true, true)).then(deliver(1)).then(check)
      .expect(h.brw.src == 1 and h.brw.tok == 2 and h.prevBrw == EMPTY and SAFETY)
      .then(deleteSite)
      .expect(h.jar == EMPTY and h.brw == EMPTY and h.prevJar == EMPTY and h.prevBrw == EMPTY and SAFETY)

  // The site rotated the host's copy, so the device's older copy is dead: it
  // is kept out because the host's session is valid; forced in with
  // replace, it fails the check and rolls back to the host's session.
  run rotationRollbackTest =
    begin.then(syncOne).then(hostRotate)
      .expect(h.brw.tok == 2 and not(isValid(1)))
      .then(exportJar(1, false, true)).then(deliver(1))
      .expect(act.arg == "kept")
      .then(exportJar(1, true, true)).then(deliver(1))
      .expect(h.checking and h.brw.tok == 1)
      .then(check)
      .expect(act.arg == "rollback" and h.brw.tok == 2 and h.jar.tok == 1 and SAFETY)

  // An import whose session the site has already ended rolls back; with no
  // valid previous session the person signs in live.
  run deadImportTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(deviceLogout(1, true))
      .expect(queued(1).kind == "logout")
      .then(login(1)).then(exportJar(1, false, true))
      .then(all { s' = { ...s, valid: s.valid.exclude(Set(2)) }, act' = act })
      .then(send(1, s.dev.get(1).queue.filter(q => q.kind == "logout").fold(NOMSG, (a, q) => q)))
      .then(send(1, queued(1)))
      .then(receive(s.toHost.filter(q => q.kind == "jar").fold(NOMSG, (a, q) => q)))
      .expect(act.arg == "import")
      .then(check)
      .expect(act.arg == "rollback" and h.brw == EMPTY and h.jar == EMPTY and SAFETY)

  // Logout propagation: the session from that device is deleted on the host,
  // even when the site did not end it; a later login syncs again.
  run logoutTest =
    begin.then(syncOne).then(deviceLogout(1, false))
      .expect(isValid(1))
      .then(deliver(1))
      .expect(act.arg == "logout" and h.brw == EMPTY and h.jar == EMPTY and s.loSeen.get(11) == 1 and SAFETY)
      .then(restore.fail())

  // A logout from another device leaves this one's session.
  run logoutOtherDeviceTest =
    begin.then(syncOne).then(pair(2)).then(grant(21)).then(hostProvider(inflightP)).then(contact(2))
      .then(login(2)).then(deviceLogout(2, false)).then(deliver(2))
      .expect(act.arg == "logout" and h.brw.src == 1 and SAFETY)

  // A jar sent before the logout and delivered after it is refused.
  run logoutOvertakesJarTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(deviceLogout(1, false)).then(send(1, queued(1)))
      .then(receive(s.toHost.filter(q => q.kind == "logout").fold(NOMSG, (a, q) => q)))
      .then(receive(inflight))
      .expect(act.arg == "replay" and h.brw == EMPTY and SAFETY)

  // Replay of a captured jar after the logout is refused.
  run replayTest =
    begin.then(syncOne).then(deviceLogout(1, false)).then(deliver(1))
      .then(replay(jarOf(1, 1, 1, 0, 1, 0, 1, false, 0, 0)))
      .then(receive(inflight))
      .expect(act.arg == "replay" and h.brw == EMPTY and SAFETY)

  // Device removal: once the host applies the revoke, the device's jars are
  // refused and the device wipes its queue at its next contact.
  run removalTest =
    begin.then(syncOne).then(removeDevice(1)).then(hostProvider(inflightP))
      .expect(h.revoked.contains(11) and h.known == 1)
      .expect(h.jar == EMPTY and h.brw == EMPTY and isValid(1) and removalCleared)
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "unknown_key" and h.brw == EMPTY)
      .then(exportJar(1, true, true)).then(contact(1))
      .expect(s.dev.get(1).removed and s.dev.get(1).queue == Set() and SAFETY)

  // A heartbeat naming the removal stops imports at once, before the revoke
  // itself arrives.
  run removalHeartbeatTest =
    begin.then(syncOne).then(removeDevice(1)).then(dropProvider(inflightP))
      .then(heartbeat).then(hostProvider(inflightP))
      .expect(h.head == 1 and not(synced))
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "unavailable")
      .then(pull)
      .expect(h.revoked.contains(11) and SAFETY)

  // With the revoke and every heartbeat lost, the lost device's jar gets
  // in only within the heartbeat timeout of the removal.
  run removalBoundTest =
    begin.then(syncOne).then(removeDevice(1)).then(dropProvider(inflightP))
      .then(tick).then(tick)
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "import" and importAfterRemoval and SAFETY)
      .then(tick)
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "unavailable" and SAFETY)

  // A heartbeat issued before the removal and delivered late counts from its
  // issue time, so it does not stretch the window.
  run lateHeartbeatTest =
    begin.then(syncOne).then(heartbeat).then(tick).then(removeDevice(1)).then(dropProvider(REVOKE1))
      .then(tick).then(tick).then(hostProvider({ kind: "heartbeat", n: 0, k: 0, t: 0 }))
      .expect(h.lastHb == 0 and not(fresh))
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "unavailable" and SAFETY)

  // Device key rotation: removal, then pairing again with a new key, which
  // the provider must grant before its jars count.
  run repairTest =
    begin.then(syncOne).then(removeDevice(1)).then(hostProvider(inflightP)).then(contact(1))
      .then(pair(1))
      .expect(s.dev.get(1).gen == 2 and h.paired.contains(12))
      .then(contact(1)).then(selectSite(1)).then(deliver(1))
      .expect(act.arg == "unknown_key")
      .then(grant(12)).then(hostProvider(inflightP))
      .then(exportJar(1, true, true)).then(deliver(1)).then(check)
      .expect(s.imports.exists(i => i.k == 12) and secondKey and h.brw.src == 1 and SAFETY)

  // A grant that arrives after the key's revoke does not re-admit it.
  run lateGrantTest =
    begin.then(pair(2)).then(grant(21)).then(removeDevice(2))
      .then(hostProvider({ kind: "revoke", n: 1, k: 21, t: 0 }))
      .then(hostProvider({ kind: "grant", n: 0, k: 21, t: 0 }))
      .expect(not(member(21)) and SAFETY)

  // Host key rotation: the extension learns the new key at contact and drops
  // a stale jar; a jar already sent under the retired key is refused, and
  // the reply teaches the new key.
  run hostKeyRotationTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(rotateHostKey).then(contact(1))
      .expect(s.dev.get(1).queue == Set() and s.dev.get(1).hk == 2)
      .then(exportJar(1, false, true)).then(deliver(1)).then(check)
      .expect(rotatedImport and h.brw.src == 1 and SAFETY)

  run hostKeyRotationReplyTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1))).then(rotateHostKey)
      .then(receive(inflight))
      .expect(act.arg == "stale_host_key" and s.dev.get(1).hk == 2)
      .then(exportJar(1, false, true)).then(deliver(1)).then(check)
      .expect(rotatedImport and h.brw.src == 1 and SAFETY)

  // Stale offline copy: a jar queued longer than the limit is never sent,
  // and the host refuses one that is.
  run staleCopyTest =
    begin.then(login(1)).then(exportJar(1, false, true))
      .then(tick).then(tick).then(tick).then(tick)
      .then(send(1, queued(1)).fail())

  run dropOldTest =
    begin.then(login(1)).then(exportJar(1, false, true))
      .then(tick).then(tick).then(tick).then(tick)
      .then(dropOld(1, queued(1)))
      .expect(s.dev.get(1).queue == Set() and s.wire == Set() and SAFETY)

  run expiredTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(tick).then(tick).then(tick).then(tick)
      .then(heartbeat).then(hostProvider(inflightP))
      .then(receive(inflight))
      .expect(act.arg == "expired" and h.jar == EMPTY and SAFETY)

  // Deletion tombstone: an offline device's copy made before the deletion is
  // refused even after another device re-selects the site.
  run tombstoneTest =
    begin.then(pair(2)).then(grant(21)).then(hostProvider(inflightP)).then(contact(2))
      .then(selectSite(2)).then(deliver(2))
      .then(login(2)).then(exportJar(2, false, true)).then(goOffline(2))
      .then(deleteSite)
      .expect(h.epoch == 1 and not(h.selected))
      .then(contact(1))
      .expect(not(s.dev.get(1).selected))
      .then(selectSite(1)).then(deliver(1))
      .expect(act.arg == "select" and h.selected)
      .then(goOnline(2)).then(send(2, queued(2))).then(receive(inflight))
      .expect(act.arg == "stale_epoch" and h.jar == EMPTY and SAFETY)
      .then(contact(2))
      .expect(not(s.dev.get(2).selected) and s.dev.get(2).queue == Set())

  // Deletion clears the synced session and the stored jar, and a select made
  // before the deletion does not re-open the site.
  run deleteTest =
    begin.then(syncOne).then(deleteFrom(1)).then(deliver(1))
      .expect(act.arg == "delete" and h.jar == EMPTY and h.brw == EMPTY and not(h.selected))
      .then(contact(1)).then(selectSite(1)).then(send(1, queued(1)))
      .then(deleteSite).then(receive(inflight))
      .expect(act.arg == "stale_epoch" and not(h.selected) and SAFETY)

  // Deletion leaves a session the person signed in to on the host.
  run deleteKeepsLiveTest =
    begin.then(liveSignIn).then(deleteSite)
      .expect(h.brw.src == LIVE and SAFETY)

  // Sync off refuses jars at once; the extension drops its queue at contact
  // (or at the refusal: offReplyTest); logouts still apply; stored jars are
  // not restored.
  run syncOffTest =
    begin.then(syncOne).then(hostSignOut).then(login(1)).then(exportJar(1, false, true))
      .then(setSync(false)).then(contact(1))
      .expect(s.dev.get(1).queue == Set() and not(s.dev.get(1).syncOn))
      .then(exportJar(1, false, true).fail())

  run syncOffRestoreTest =
    begin.then(syncOne).then(loseSession)
      .then(setSync(false))
      .then(restore.fail())

  run syncOffLogoutTest =
    begin.then(syncOne).then(setSync(false)).then(deviceLogout(1, false)).then(deliver(1))
      .expect(act.arg == "logout" and h.brw == EMPTY and SAFETY)

  // The strict lock: off, and nothing turns it on.
  run lockTest =
    begin.then(syncOne).then(lock)
      .expect(not(h.syncOn))
      .then(setSync(true).fail())

  // A recipe version the host does not have is refused.
  run unknownRecipeTest =
    begin.then(login(1)).then(exportJar(1, false, false)).then(deliver(1))
      .expect(act.arg == "unknown_recipe" and h.jar == EMPTY and SAFETY)

  // While the host is behind the provider, it refuses and the device's next
  // send is signed afresh.
  run unavailableTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(disconnect).then(deliver(1))
      .expect(act.arg == "unavailable" and h.lastSeq.get(11) == 1)
      .then(exportJar(1, false, true)).then(connect).then(heartbeat).then(hostProvider(inflightP))
      .then(deliver(1))
      .expect(act.arg == "import" and SAFETY)

  // One import at a time; a restart mid-import rolls back.
  run busyTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(deliver(1))
      .expect(h.checking)
      .then(exportJar(1, true, true)).then(deliver(1))
      .expect(act.arg == "busy" and SAFETY)

  run restartTest =
    begin.then(syncOne).then(hostSignOut).then(login(1)).then(exportJar(1, false, true)).then(deliver(1))
      .expect(h.checking and h.jar.tok == 2)
      .then(hostRestart)
      .expect(not(h.checking) and h.jar.tok == 1 and h.brw == EMPTY and SAFETY)

  // Restore loads the stored jar after the browser lost the session.
  run restoreTest =
    begin.then(syncOne).then(loseSession)
      .then(restore)
      .expect(h.brw.tok == 1 and SAFETY)

  // Each bounded window's state is reached, with the random runs' budget.
  run removalWindowReachedTest =
    init.then(syncOne).then(heartbeat).then(tick).then(removeDevice(1)).then(dropProvider(REVOKE1))
      .then(heartbeat).then(tick).then(tick).then(lostKeyJar(1))
      .expect(s == REMOVAL and SAFETY)

  run importingWindowReachedTest =
    init.then(syncOne).then(login(1)).then(exportJar(1, true, true)).then(deliver(1))
      .then(deviceLogout(1, false))
      .then(replay(jarOf(1, 1, 1, 0, 1, 0, 1, false, 0, 0)))
      .expect(s == IMPORTING and SAFETY)

  run staleWindowReachedTest =
    init.then(syncOne).then(pair(2)).then(grant(21)).then(hostProvider(inflightP)).then(contact(2))
      .then(selectSite(2)).then(deliver(2))
      .then(login(2)).then(exportJar(2, false, true)).then(goOffline(2))
      .then(tick).then(deleteSite).then(contact(1)).then(selectSite(1)).then(send(1, queued(1)))
      .then(goOnline(2))
      .expect(s == STALE and SAFETY)

  // Extension: signing out drops a queued jar, which holds the session just
  // ended.
  run logoutDropsQueueTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(deviceLogout(1, false))
      .expect(s.dev.get(1).queue.forall(q => q.kind != "jar") and SAFETY)

  // A logout during an import of that device's session ends it: the
  // session and both copies go, and the check rolls back to nothing.
  run logoutEndsImportTest =
    begin.then(syncOne).then(login(1)).then(exportJar(1, true, true)).then(deliver(1))
      .expect(h.checking and h.brw.tok == 2 and h.prevBrw.tok == 1)
      .then(deviceLogout(1, false)).then(deliver(1))
      .expect(act.arg == "logout" and h.brw == EMPTY and h.prevBrw == EMPTY and logoutCleared and SAFETY)
      .then(check)
      .expect(act.arg == "rollback" and h.jar == EMPTY and h.brw == EMPTY and SAFETY)

  // A delete refused while the host is behind goes back in the queue and is
  // signed afresh.
  run deleteRetryTest =
    begin.then(syncOne).then(deleteFrom(1)).then(disconnect).then(deliver(1))
      .expect(act.arg == "unavailable" and queued(1).kind == "delete" and h.lastSeq.get(11) == 2)
      .then(connect).then(deliver(1))
      .expect(act.arg == "delete" and h.epoch == 1 and h.jar == EMPTY and h.lastSeq.get(11) == 3 and SAFETY)

  // A jar refused while the host is behind is not resent, so it never comes
  // back beside a later logout; the old frame replayed is refused.
  run noJarRetryTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(deviceLogout(1, false)).then(disconnect).then(receive(inflight))
      .expect(act.arg == "unavailable" and s.dev.get(1).queue.forall(q => q.kind != "jar"))
      .then(connect).then(deliver(1))
      .expect(act.arg == "logout")
      .then(replay(jarOf(1, 1, 1, 0, 1, 0, 1, false, 0, 0))).then(receive(inflight))
      .expect(act.arg == "replay" and h.jar == EMPTY and SAFETY)

  // ... nor after the extension learned sync is off.
  run offNoRetryTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(setSync(false)).then(contact(1)).then(setSync(true)).then(disconnect)
      .then(receive(inflight))
      .expect(act.arg == "unavailable" and s.dev.get(1).queue == Set() and SAFETY)

  // Of two jars refused in turn, neither comes back: the extension exports
  // its current session afresh.
  run freshExportTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(deviceRotate(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(disconnect)
      .then(receive(s.toHost.filter(q => q.seq == 1).fold(NOMSG, (a, q) => q)))
      .then(receive(inflight))
      .expect(act.arg == "unavailable" and s.dev.get(1).queue == Set())
      .then(connect).then(exportJar(1, false, true)).then(deliver(1))
      .expect(act.arg == "import" and h.brw.tok == 2 and SAFETY)

  // A logout overheard by the device's next jar still applies: it goes by
  // its logout count, not its sequence number.
  run overheardLogoutTest =
    begin.then(syncOne).then(deviceLogout(1, false)).then(send(1, queued(1)))
      .then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(receive(s.toHost.filter(q => q.kind == "jar").fold(NOMSG, (a, q) => q)))
      .expect(act.arg == "kept" and h.lastSeq.get(11) == 3)
      .then(receive(inflight))
      .expect(act.arg == "logout" and h.jar == EMPTY and h.brw == EMPTY and SAFETY)
      .then(exportJar(1, false, true)).then(deliver(1))
      .expect(act.arg == "import" and h.brw.tok == 2 and SAFETY)

  // A delete overheard by the device's next select still applies: it goes by
  // its epoch.
  run overheardDeleteTest =
    begin.then(syncOne).then(deleteFrom(1)).then(send(1, queued(1)))
      .then(selectSite(1)).then(send(1, queued(1)))
      .then(receive(s.toHost.filter(q => q.kind == "select").fold(NOMSG, (a, q) => q)))
      .expect(act.arg == "select")
      .then(receive(inflight))
      .expect(act.arg == "delete" and h.epoch == 1 and h.jar == EMPTY and not(h.selected) and SAFETY)

  // The welcome on reconnect names a removal made while the channel was
  // down, so the host is behind until it pulls.
  run reconnectTest =
    begin.then(syncOne).then(disconnect).then(removeDevice(1)).then(connect)
      .expect(h.head == 1 and not(synced))
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "unavailable" and SAFETY)
      .then(pull).then(lostKeyJar(1)).then(receive(s.toHost.filter(q => q.seq == 3).fold(NOMSG, (a, q) => q)))
      .expect(act.arg == "unknown_key" and SAFETY)

  // A heartbeat that names a position behind the head is old: it does not
  // count, as in P6.
  run oldHeartbeatTest =
    begin.then(syncOne).then(tick).then(heartbeat).then(removeDevice(1))
      .then(hostProvider({ kind: "revoke", n: 1, k: 11, t: 1 })).then(tick).then(tick)
      .then(hostProvider({ kind: "heartbeat", n: 0, k: 0, t: 1 }))
      .expect(h.lastHb == 0 and not(fresh) and SAFETY)

  // Another key's removal the host has heard of but not applied stops every
  // import, not just that key's.
  run otherKeyBehindTest =
    begin.then(syncOne).then(pair(2)).then(grant(21)).then(hostProvider(inflightP))
      .then(removeDevice(2)).then(dropProvider(inflightP)).then(heartbeat).then(hostProvider(inflightP))
      .expect(h.head == 1 and h.known == 0)
      .then(exportJar(1, true, true)).then(deliver(1))
      .expect(act.arg == "unavailable" and SAFETY)

  // A lost device's replace counts until the host hears of its removal,
  // within P1's bound, and never after.
  run lostDeviceConsentTest =
    begin.then(liveSignIn).then(removeDevice(1)).then(dropProvider(inflightP))
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "import" and importAfterRemoval and SAFETY)
      .then(tick).then(tick).then(tick).then(check)
      .then(lostKeyJar(1)).then(receive(inflight))
      .expect(act.arg == "unavailable" and SAFETY)

  // A lost grant frame only delays admission: pull fetches the grants.
  run lostGrantTest =
    begin.then(pair(2)).then(grant(21)).then(dropProvider(inflightP))
      .expect(not(member(21)))
      .then(pull)
      .expect(member(21) and SAFETY)

  // Turning sync off or locking it mid-import rolls back at once.
  run offDuringImportTest =
    begin.then(syncOne).then(hostSignOut).then(login(1)).then(exportJar(1, false, true)).then(deliver(1))
      .expect(h.checking and h.jar.tok == 2)
      .then(setSync(false))
      .expect(not(h.checking) and h.jar.tok == 1 and h.brw == EMPTY and SAFETY)

  run lockDuringImportTest =
    begin.then(syncOne).then(hostSignOut).then(login(1)).then(exportJar(1, false, true)).then(deliver(1))
      .then(lock)
      .expect(not(h.checking) and h.jar.tok == 1 and h.brw == EMPTY and SAFETY)

  // A logout from a key paired here applies before the key's grant
  // arrives, and raises its sequence number, so the older jar that follows
  // is a replay.
  run pendingLogoutTest =
    begin.then(pair(2)).then(contact(2)).then(selectSite(2)).then(send(2, queued(2)))
      .then(login(2)).then(exportJar(2, false, true)).then(send(2, queued(2)))
      .then(deviceLogout(2, false)).then(send(2, queued(2)))
      .then(receive(s.toHost.filter(q => q.kind == "logout").fold(NOMSG, (a, q) => q)))
      .expect(act.arg == "logout" and h.lastSeq.get(21) == 3)
      .then(grant(21)).then(hostProvider(inflightP))
      .then(receive(s.toHost.filter(q => q.kind == "jar").fold(NOMSG, (a, q) => q)))
      .expect(act.arg == "replay" and h.jar == EMPTY and SAFETY)

  // A lost device can put back a session it holds, even one its person
  // logged out of locally (its jar claims the latest logout count), but
  // only within P1's bound.
  run lostDeviceOldTokenTest =
    begin.then(syncOne).then(deviceLogout(1, false)).then(deliver(1))
      .expect(h.brw == EMPTY and isValid(1))
      .then(removeDevice(1)).then(dropProvider(inflightP))
      .then(lostKey(1, 1, false, 1, 1, true)).then(receive(inflight))
      .expect(act.arg == "import" and h.brw.tok == 1 and h.brw.fromCopy and SAFETY)
      .then(tick).then(tick).then(tick).then(check)
      .then(lostKey(1, 1, false, 1, 1, true)).then(receive(inflight))
      .expect(act.arg == "unavailable" and SAFETY)

  // Once the host has applied a key's removal, that key's jar is refused,
  // whatever else the key has sent.
  run revokedKeyTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(removeDevice(1)).then(hostProvider(inflightP))
      .then(receive(inflight))
      .expect(act.arg == "unknown_key" and h.jar == EMPTY and SAFETY)

  // A rollback with no previous jar leaves none: the failed candidate goes.
  run rollbackCandidateTest =
    begin.then(liveSignIn).then(login(1)).then(exportJar(1, true, true)).then(deliver(1))
      .expect(act.arg == "import" and h.prevBrw.src == LIVE)
      .then(deviceRotate(1)).then(check)
      .expect(act.arg == "rollback" and h.jar == EMPTY and h.brw.src == LIVE and SAFETY)

  // A refused select: the extension shows the site unselected once it has
  // the reply or reads the state, so the person can select it again; a jar
  // that went out before finds the site closed.
  run reselectTest =
    begin.then(deleteSite).then(contact(1)).then(selectSite(1)).then(login(1)).then(exportJar(1, false, true))
      .then(send(1, s.dev.get(1).queue.filter(q => q.kind == "select").fold(NOMSG, (a, q) => q)))
      .then(send(1, queued(1))).then(disconnect)
      .then(decide(s.toHost.filter(q => q.kind == "select").fold(NOMSG, (a, q) => q), false))
      .expect(act.arg == "unavailable" and s.dev.get(1).selected)
      .then(connect).then(receive(inflight))
      .expect(act.arg == "not_selected" and h.jar == EMPTY and not(s.dev.get(1).selected) and SAFETY)
      .then(selectSite(1)).then(deliver(1))
      .expect(act.arg == "select" and h.selected and SAFETY)

  // A delete whose reply is lost, or reaches an offline extension, is not
  // queued again.
  run lostReplyTest =
    begin.then(syncOne).then(deleteFrom(1)).then(send(1, queued(1))).then(disconnect)
      .then(decide(inflight, false))
      .expect(act.arg == "unavailable" and s.dev.get(1).queue == Set() and SAFETY)

  run offlineReplyTest =
    begin.then(syncOne).then(deleteFrom(1)).then(send(1, queued(1))).then(goOffline(1)).then(disconnect)
      .then(receive(inflight))
      .expect(act.arg == "unavailable" and s.dev.get(1).queue == Set() and SAFETY)

  // An extension that learns sync is off drops a queued select as well as
  // jars; the host refuses a select already sent.
  run offDropsSelectTest =
    begin.then(deleteSite).then(contact(1)).then(selectSite(1)).then(setSync(false)).then(contact(1))
      .expect(s.dev.get(1).queue == Set() and not(s.dev.get(1).selected) and SAFETY)

  run offSelectTest =
    begin.then(deleteSite).then(contact(1)).then(selectSite(1)).then(send(1, queued(1)))
      .then(setSync(false)).then(receive(inflight))
      .expect(act.arg == "sync_off" and not(h.selected) and SAFETY)

  // An old logout or delete replayed later removes nothing newer.
  run staleLogoutReplayTest =
    begin.then(syncOne).then(deviceLogout(1, false)).then(deliver(1))
      .then(login(1)).then(exportJar(1, false, true)).then(deliver(1)).then(check)
      .expect(h.brw.tok == 2 and h.brw.lo == 1)
      .then(replay(logoutOf(1, 1, 2, 0, 1, 0))).then(receive(inflight))
      .expect(act.arg == "logout" and h.brw.tok == 2 and h.jar.tok == 2 and SAFETY)

  run staleDeleteReplayTest =
    begin.then(syncOne).then(deleteFrom(1)).then(deliver(1))
      .then(contact(1)).then(selectSite(1)).then(deliver(1))
      .then(exportJar(1, false, true)).then(deliver(1)).then(check)
      .expect(h.epoch == 1 and h.jar.tok == 1 and h.selected)
      .then(replay({ ...NOMSG, kind: "delete", d: 1, gen: 1, seq: 2, epoch: 0, dels: 0, lo: 0 }))
      .then(receive(inflight))
      .expect(act.arg == "stale_epoch" and h.jar.tok == 1 and h.selected and SAFETY)

  // Import identity: re-importing the same session is checked again; if
  // the site has rotated it meanwhile, it rolls back, though an identical
  // jar passed the check before.
  run sameJarRecheckTest =
    begin.then(syncOne).then(exportJar(1, true, true)).then(deliver(1))
      .expect(act.arg == "import" and h.jar.tok == 1 and h.prevJar.tok == 1 and h.jar != h.prevJar)
      .then(deviceRotate(1)).then(check)
      .expect(act.arg == "rollback" and h.brw == EMPTY and SAFETY)

  // A removed key's select or delete is refused once the host has applied
  // the removal, even when the extension knows the current epoch.
  run removedSelectTest =
    begin.then(syncOne).then(deleteFrom(1)).then(deliver(1)).then(contact(1))
      .then(removeDevice(1)).then(hostProvider(inflightP))
      .then(selectSite(1)).then(deliver(1))
      .expect(act.arg == "unknown_key" and not(h.selected) and s.admits.size() == 1 and SAFETY)

  // A logout or delete takes effect though its reply is lost.
  run lostReplyLogoutTest =
    begin.then(syncOne).then(deviceLogout(1, false)).then(send(1, queued(1)))
      .then(decide(inflight, false))
      .expect(act.arg == "logout" and h.jar == EMPTY and h.brw == EMPTY and s.loSeen.get(11) == 1 and SAFETY)

  run lostReplyDeleteTest =
    begin.then(syncOne).then(deleteFrom(1)).then(send(1, queued(1)))
      .then(decide(inflight, false))
      .expect(act.arg == "delete" and h.epoch == 1 and h.jar == EMPTY and not(h.selected) and SAFETY)

  // A select in flight is not taken for a refused one: the extension stays
  // selected until the host has seen the select's sequence number, and its
  // queued jar is imported.
  run inflightSelectTest =
    begin.then(deleteSite).then(contact(1)).then(selectSite(1)).then(send(1, queued(1)))
      .then(login(1)).then(exportJar(1, false, true)).then(contact(1))
      .expect(s.dev.get(1).selected and queued(1).kind == "jar")
      .then(receive(inflight))
      .expect(act.arg == "select" and s.dev.get(1).selected)
      .then(contact(1)).then(deliver(1))
      .expect(act.arg == "import" and s.dev.get(1).selected and SAFETY)

  // A select overheard by the device's next frame is refused as a replay;
  // the extension then shows the site unselected.
  run overheardSelectTest =
    begin.then(deleteSite).then(contact(1)).then(selectSite(1)).then(send(1, queued(1)))
      .then(login(1)).then(deviceLogout(1, false)).then(send(1, queued(1)))
      .then(receive(s.toHost.filter(q => q.kind == "logout").fold(NOMSG, (a, q) => q)))
      .expect(not(s.dev.get(1).selected))
      .then(receive(inflight))
      .expect(act.arg == "replay" and not(h.selected) and SAFETY)

  // A removed key's logout deletes what that key sent, never what its
  // replacement sent.
  run removedKeyLogoutTest =
    begin.then(syncOne).then(removeDevice(1)).then(hostProvider(inflightP))
      .then(contact(1)).then(pair(1)).then(grant(12)).then(hostProvider(inflightP)).then(contact(1))
      .then(selectSite(1)).then(deliver(1))
      .then(exportJar(1, true, true)).then(deliver(1)).then(check)
      .expect(h.jar.gen == 2 and h.brw.gen == 2)
      .then(lostKey(1, 1, true, 0, 2, false)).then(receive(inflight))
      .expect(act.arg == "logout" and h.jar.gen == 2 and h.brw.gen == 2 and SAFETY)

  // A host that was offline at the removal keeps the removed device's
  // session until it catches up, and then deletes it: the stored jar and the
  // session in the browser, even one the site has rotated since.
  run offlineRemovalTest =
    begin.then(syncOne).then(disconnect).then(removeDevice(1)).then(hostRotate)
      .expect(h.jar.src == 1 and h.brw.tok == 2 and SAFETY)
      .then(connect)
      .expect(h.head == 1 and h.known == 0 and h.brw.src == 1 and SAFETY)
      .then(pull)
      .expect(h.jar == EMPTY and h.brw == EMPTY and isValid(2) and SAFETY)
      .then(restore.fail())

  // The same after a restart: the stored jar goes before it can be loaded.
  run restartRemovalTest =
    begin.then(syncOne).then(removeDevice(1)).then(hostRestart).then(loseSession).then(connect).then(pull)
      .expect(h.jar == EMPTY and SAFETY)
      .then(restore.fail())

  // What a lost device put on the host within P1's bound goes too.
  run lostDeviceCleanedTest =
    begin.then(removeDevice(1)).then(dropProvider(inflightP)).then(lostKeyJar(1)).then(receive(inflight)).then(check)
      .expect(importAfterRemoval and h.brw.fromCopy and SAFETY)
      .then(pull)
      .expect(h.jar == EMPTY and h.brw == EMPTY and SAFETY)

  // Removing one device leaves another device's session and a live sign-in.
  run removalOtherDeviceTest =
    begin.then(syncOne).then(pair(2)).then(grant(21)).then(hostProvider(inflightP))
      .then(removeDevice(2)).then(hostProvider(inflightP))
      .expect(h.revoked == Set(21) and h.jar.src == 1 and h.brw.src == 1 and SAFETY)
      .then(loseSession).then(liveSignIn).then(removeDevice(1)).then(hostProvider(inflightP))
      .expect(h.jar == EMPTY and h.brw.src == LIVE and SAFETY)

  // A removal during that device's import: the check fails and rolls back to
  // the session that was there before.
  run removalDuringImportTest =
    begin.then(liveSignIn).then(login(1)).then(exportJar(1, true, true)).then(deliver(1))
      .expect(h.checking and h.prevBrw.src == LIVE)
      .then(removeDevice(1)).then(hostProvider(inflightP))
      .expect(h.checking and h.jar == EMPTY and h.brw == EMPTY and SAFETY)
      .then(check)
      .expect(act.arg == "rollback" and h.jar == EMPTY and h.brw.src == LIVE and SAFETY)

  // A removal during another device's import: a rollback does not bring the
  // removed device's previous copies back.
  run removalPreviousCopyTest =
    begin.then(syncOne).then(pair(2)).then(grant(21)).then(hostProvider(inflightP)).then(contact(2))
      .then(selectSite(2)).then(deliver(2)).then(login(2)).then(exportJar(2, true, true)).then(deliver(2))
      .expect(h.checking and h.jar.src == 2 and h.prevJar.src == 1)
      .then(removeDevice(1)).then(hostProvider(inflightP))
      .expect(h.jar.src == 2 and h.prevJar == EMPTY and h.prevBrw == EMPTY and SAFETY)
      .then(deviceRotate(2)).then(check)
      .expect(act.arg == "rollback" and h.jar == EMPTY and h.brw == EMPTY and SAFETY)

  // Removal deletes while sync is off too: it only removes.
  run removalWhileOffTest =
    begin.then(syncOne).then(setSync(false)).then(removeDevice(1)).then(hostProvider(inflightP))
      .expect(h.jar == EMPTY and h.brw == EMPTY and SAFETY)

  // A sync_off reply turns the extension's switch off at once: it drops its
  // queued jar and exports no more.
  run offReplyTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(exportJar(1, false, true)).then(setSync(false)).then(receive(inflight))
      .expect(act.arg == "sync_off" and not(s.dev.get(1).syncOn) and s.dev.get(1).queue == Set() and SAFETY)
      .then(exportJar(1, false, true).fail())

  // A frame from a key not yet granted still raises its sequence number,
  // so it is a replay once the grant arrives.
  run pendingJarReplayTest =
    begin.then(pair(2)).then(contact(2)).then(selectSite(2))
      .then(login(2)).then(exportJar(2, false, true)).then(send(2, queued(2)))
      .then(receive(inflight))
      .expect(act.arg == "unknown_key" and h.lastSeq.get(21) == 1)
      .then(grant(21)).then(hostProvider(inflightP))
      .then(replay(s.wire.filter(q => q.kind == "jar").fold(NOMSG, (a, q) => q))).then(receive(inflight))
      .expect(act.arg == "replay" and h.jar == EMPTY and SAFETY)

  // A delete refused while an import is checked goes back in the queue.
  run busyDeleteRetryTest =
    begin.then(syncOne).then(exportJar(1, true, true)).then(deliver(1))
      .expect(h.checking)
      .then(deleteFrom(1)).then(deliver(1))
      .expect(act.arg == "busy" and queued(1).kind == "delete")
      .then(check).then(deliver(1))
      .expect(act.arg == "delete" and h.epoch == 1 and h.jar == EMPTY and SAFETY)

  // The stored jar is never loaded over a valid live sign-in.
  run restoreKeepsLiveTest =
    begin.then(syncOne).then(loseSession).then(liveSignIn)
      .expect(h.brw.src == LIVE and isValid(h.jar.tok))
      .then(restore.fail())

  // A logout from a copy of a removed key raises the key's logout count, so
  // the person's own older jar under that key is refused after it, as it
  // would be after the person's own logout.
  run copyLogoutTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(removeDevice(1))
      .then(lostKey(1, 1, true, 0, 1, false)).then(receive(inflight))
      .expect(act.arg == "logout" and h.logouts.get(11) == 1)
      .then(deliver(1))
      .expect(act.arg == "replay" and h.jar == EMPTY and SAFETY)

  // The check commits only the candidate itself: an import replaces the
  // browser's session, even one that is still valid.
  run candidateInBrowserTest =
    begin.then(liveSignIn).then(login(1)).then(exportJar(1, true, true)).then(send(1, queued(1)))
      .then(decide(inflight, false))
      .expect(act.arg == "import" and h.brw == h.jar and h.prevBrw.src == LIVE)
      .then(deviceRotate(1)).then(check)
      .expect(act.arg == "rollback" and h.brw.src == LIVE and h.jar == EMPTY and SAFETY)

  // A jar refused while sync was off still raises the key's sequence
  // number, so replayed later it is refused.
  run offReplayTest =
    begin.then(login(1)).then(exportJar(1, false, true)).then(send(1, queued(1)))
      .then(setSync(false)).then(decide(inflight, false))
      .expect(act.arg == "sync_off" and h.lastSeq.get(11) == 1)
      .then(setSync(true)).then(replay(s.wire.fold(NOMSG, (a, q) => q))).then(receive(inflight))
      .expect(act.arg == "replay" and h.jar == EMPTY and SAFETY)

  // A select is refused without a fresh heartbeat, like any frame.
  run staleSelectTest =
    begin.then(deleteSite).then(contact(1)).then(selectSite(1)).then(tick).then(tick).then(tick)
      .then(deliver(1))
      .expect(act.arg == "unavailable" and not(h.selected) and SAFETY)
}
