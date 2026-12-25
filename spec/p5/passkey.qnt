// -*- mode: Bluespec; -*-
/**
 * P5, part 2: the agent passkey's one-assertion window (docs/SEAM.md,
 * Passkeys and WebAuthn, and the agent-passkey feasibility gate). An agent
 * passkey signs only for a ceremony a person approved, at most once per
 * approval, before the approval expires and never after a revoke.
 *
 * Owner: lane S3. Version: 1. Change this model, spec/p5/README.md and the
 * drivers that replay it in the same pull request as any change to the
 * behaviour modelled here (SEAM.md, Formal models).
 *
 * This model states what lane I1's mechanism must achieve, not how. The
 * authenticator here offers two things CDP's virtual authenticator does not
 * obviously offer: a permit bound to one challenge, and a permit consumed
 * by the assertion itself rather than by Relay after it sees
 * `credentialAsserted`. I1 must show a mechanism with both properties, or
 * the agent passkey stays off (SEAM.md). The mutants show what goes wrong
 * without each one.
 *
 * Processes:
 *   person  approves an assertion for a challenge (C4), with an expiry.
 *   relay   arms one approval at a time: it marks the approval consumed and
 *           reserves the next signature counter value, both durably, then
 *           loads the credential with a permit for the approved challenge.
 *           It disarms at expiry, on a cancelled ceremony and on a revoke.
 *   page    starts ceremonies with any challenge, as many as it likes,
 *           including the approved one again.
 *   authenticator  signs a live ceremony only while loaded, only for the
 *           permitted challenge, and drops the credential as it signs.
 *
 * Abstractions:
 *   - A challenge stands for everything the approval binds: challenge, RP
 *     ID, origin, account, agent and epoch.
 *   - Time is one counter. An approval expires TTL ticks after it is made:
 *     it can be armed and sign strictly before then, never at or after. The
 *     tick that reaches the expiry disarms it in the same step.
 *   - A crash loses the authenticator (a virtual authenticator does not
 *     survive the browser), the live ceremonies and any assertion event not
 *     yet seen. Durable state survives: approvals and the stored counter.
 *
 * Ghost variables: `asserts` (every assertion made, numbered by
 * `nAsserts`), `lastCtr`, `ctrReused`, `afterRevoke` and `expAt`.
 *
 * Checks (spec/p5/README.md): `quint test` runs the scenarios below, `quint
 * run --invariant SAFETY` checks random traces, and `quint verify` checks
 * every trace of up to 8 steps from `init`.
 */
module passkey {
  pure val APPROVALS = Set(1, 2)
  pure val CERS = Set(1, 2, 3)
  pure val CHALLENGES = Set(1, 2)
  pure val TTL = 2
  pure val MAX_TIME = 5
  pure val NONE = -1

  // st: none, open (approved, not yet used), armed (consumed: the
  // credential was loaded for it), done (its assertion was seen) or closed
  // (expired, revoked or cancelled before an assertion).
  type Approval = { ch: int, exp: int, st: str }
  type Cer = { ch: int, live: bool }
  // n numbers assertions in order, so two identical signatures are two
  // records.
  type Assertion = { n: int, a: int, ch: int, ctr: int, at: int }

  type State = {
    ap: int -> Approval,
    cer: int -> Cer,
    // The authenticator.
    loaded: bool,
    permitCh: int,
    authCtr: int,
    // Relay.
    armedAp: int,
    stored: int,
    // Assertions made whose credentialAsserted event Relay has not seen.
    pending: Set[int],
    revoked: bool,
    now: int,
    // Ghosts.
    asserts: Set[Assertion],
    nAsserts: int,
    lastCtr: int,
    ctrReused: bool,
    afterRevoke: bool,
    // Each approval's expiry as the person approved it.
    expAt: int -> int,
  }

  type Act = { kind: str, a: int, i: int, c: int }

  pure val INIT: State = {
    ap: APPROVALS.mapBy(_ => { ch: 0, exp: 0, st: "none" }),
    cer: CERS.mapBy(_ => { ch: 0, live: false }),
    loaded: false,
    permitCh: NONE,
    authCtr: 0,
    armedAp: NONE,
    stored: 0,
    pending: Set(),
    revoked: false,
    now: 0,
    asserts: Set(),
    nAsserts: 0,
    lastCtr: 0,
    ctrReused: false,
    afterRevoke: false,
    expAt: APPROVALS.mapBy(_ => 0),
  }

  var s: State
  var act: Act

  pure def mk(kind: str, a: int, i: int, c: int): Act = { kind: kind, a: a, i: i, c: c }

  // Unload the credential and close the armed approval if it has no
  // assertion yet.
  pure def disarm(st: State): State =
    if (st.armedAp == NONE) { ...st, loaded: false, permitCh: NONE }
    else { ...st, loaded: false, permitCh: NONE, armedAp: NONE,
      ap: st.ap.set(st.armedAp,
        if (st.pending.contains(st.armedAp)) st.ap.get(st.armedAp)
        else { ...st.ap.get(st.armedAp), st: "closed" }) }

  action init = all { s' = INIT, act' = mk("init", 0, 0, 0) }

  // The person approves an assertion for challenge c (C4 inbox).
  action approve(a: int, c: int): bool = all {
    not(s.revoked),
    s.ap.get(a).st == "none",
    s' = { ...s, ap: s.ap.set(a, { ch: c, exp: s.now + TTL, st: "open" }),
      expAt: s.expAt.set(a, s.now + TTL) },
    act' = mk("approve", a, 0, c),
  }

  // The page (or the agent, through it) starts a ceremony.
  action startCeremony(i: int, c: int): bool = all {
    not(s.cer.get(i).live),
    s' = { ...s, cer: s.cer.set(i, { ch: c, live: true }) },
    act' = mk("startCeremony", 0, i, c),
  }

  // Relay arms approval a for a live ceremony with its challenge: one at a
  // time, before expiry, not after a revoke. The approval is consumed and
  // the counter reserved before the credential is loaded.
  action arm(a: int, i: int): bool =
    val x = s.ap.get(a)
    all {
      not(s.revoked),
      s.armedAp == NONE,
      x.st == "open",
      s.now < x.exp,
      s.cer.get(i).live,
      s.cer.get(i).ch == x.ch,
      s' = { ...s,
        ap: s.ap.set(a, { ...x, st: "armed" }),
        stored: s.stored + 1,
        authCtr: s.stored + 1,
        loaded: true,
        permitCh: x.ch,
        armedAp: a },
      act' = mk("arm", a, i, x.ch),
    }

  // The authenticator signs ceremony i, consuming the permit as it signs.
  action assertion(i: int): bool =
    val c = s.cer.get(i)
    all {
      s.loaded,
      c.live,
      c.ch == s.permitCh,
      s' = { ...s,
        cer: s.cer.set(i, { ...c, live: false }),
        loaded: false,
        asserts: s.asserts.union(Set({ n: s.nAsserts, a: s.armedAp, ch: c.ch, ctr: s.authCtr, at: s.now })),
        nAsserts: s.nAsserts + 1,
        pending: if (s.armedAp == NONE) s.pending else s.pending.union(Set(s.armedAp)),
        ctrReused: s.ctrReused or s.authCtr <= s.lastCtr,
        lastCtr: if (s.authCtr > s.lastCtr) s.authCtr else s.lastCtr,
        afterRevoke: s.afterRevoke or s.revoked },
      act' = mk("assertion", s.armedAp, i, c.ch),
    }

  // Relay sees credentialAsserted for approval a and records the outcome.
  action observe(a: int): bool = all {
    s.pending.contains(a),
    s' = { ...s,
      pending: s.pending.exclude(Set(a)),
      ap: s.ap.set(a, { ...s.ap.get(a), st: "done" }),
      armedAp: if (s.armedAp == a) NONE else s.armedAp,
      loaded: if (s.armedAp == a) false else s.loaded,
      permitCh: if (s.armedAp == a) NONE else s.permitCh },
    act' = mk("observe", a, 0, 0),
  }

  // The page cancels ceremony i; if it was the armed one, Relay disarms.
  action cancel(i: int): bool =
    val st = { ...s, cer: s.cer.set(i, { ...s.cer.get(i), live: false }) }
    all {
      s.cer.get(i).live,
      s' = if (s.loaded and s.cer.get(i).ch == s.permitCh) disarm(st) else st,
      act' = mk("cancel", 0, i, 0),
    }

  // Time passes; an armed approval that expires is disarmed in the same
  // step.
  action tick: bool =
    val st = { ...s, now: s.now + 1 }
    all {
      s.now < MAX_TIME,
      s' = if (s.armedAp != NONE and st.now >= s.ap.get(s.armedAp).exp) disarm(st) else st,
      act' = mk("tick", 0, 0, 0),
    }

  // latch or Relay revokes the agent: every open approval closes, and the
  // credential is unloaded.
  action revoke: bool =
    val st = disarm({ ...s, revoked: true })
    all {
      not(s.revoked),
      s' = { ...st, ap: APPROVALS.mapBy(a =>
        if (st.ap.get(a).st == "open") { ...st.ap.get(a), st: "closed" } else st.ap.get(a)) },
      act' = mk("revoke", 0, 0, 0),
    }

  // The browser crashes: the authenticator, live ceremonies and unseen
  // events are gone; approvals and the stored counter are durable.
  action crash: bool = all {
    s' = { ...s, loaded: false, permitCh: NONE, armedAp: NONE, pending: Set(),
      cer: CERS.mapBy(_ => { ch: 0, live: false }) },
    act' = mk("crash", 0, 0, 0),
  }

  // Progress is listed several times: the simulator picks among enabled
  // branches, so this weights random traces toward finished ceremonies
  // rather than ending in an early revoke.
  action progress = {
    nondet a = APPROVALS.oneOf()
    nondet i = CERS.oneOf()
    nondet c = CHALLENGES.oneOf()
    any { approve(a, c), startCeremony(i, c), arm(a, i), assertion(i), observe(a) }
  }

  action other = {
    nondet i = CERS.oneOf()
    any { cancel(i), tick, revoke, crash }
  }

  action step = any { progress, progress, progress, progress, other }

  // Safety.

  // At most one assertion per approval, across crashes and racing
  // ceremonies.
  val oneAssertion = APPROVALS.forall(a => s.asserts.filter(x => x.a == a).size() <= 1)
  // Every assertion belongs to an approval and signs the approved challenge.
  val approvedOnly = s.asserts.forall(x => x.a != NONE)
  val challengeBound = s.asserts.forall(x => x.a != NONE implies x.ch == s.ap.get(x.a).ch)
  // Every assertion falls strictly before its approval expires, as the
  // person approved it.
  val withinWindow = s.asserts.forall(x => x.a != NONE implies x.at < s.expAt.get(x.a))
  // Nothing is signed after a revoke.
  val noAssertAfterRevoke = not(s.afterRevoke)
  // The signature counter strictly increases across crashes.
  val counterIncreases = not(s.ctrReused)

  val SAFETY = and {
    oneAssertion, approvedOnly, challengeBound, withinWindow, noAssertAfterRevoke, counterIncreases,
  }

  // Observations.
  val twoAsserted = s.asserts.size() == 2
  // A crash just now, with an assertion whose event Relay never saw.
  val crashedAfterAssert = act.kind == "crash" and s.asserts.exists(x => x.a != NONE and s.ap.get(x.a).st == "armed")

  // Scenarios.

  run assertOnceTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1)).then(observe(1))
      .expect(s.ap.get(1).st == "done" and s.asserts.size() == 1 and SAFETY)

  // A page that starts the approved challenge again gets nothing: the permit
  // went with the first assertion.
  run secondCeremonyTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(startCeremony(2, 1)).then(arm(1, 1))
      .then(assertion(1))
      .then(assertion(2).fail())

  // A racing ceremony for another challenge is never signed.
  run racingChallengeTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(startCeremony(2, 2)).then(arm(1, 1))
      .then(assertion(2).fail())

  // A crash after the assertion and before Relay sees it: the approval stays
  // consumed, so it is never armed again, and the counter moves on.
  run crashAfterAssertTest =
    init.then(approve(1, 1)).then(approve(2, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1))
      .then(crash)
      .expect(crashedAfterAssert)
      .then(startCeremony(1, 1)).then(arm(2, 1)).then(assertion(1))
      .expect(s.asserts.size() == 2 and SAFETY)

  run noRearmAfterCrashTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1))
      .then(crash).then(startCeremony(1, 1))
      .then(arm(1, 1).fail())

  // A crash while armed unloads the credential: nothing signs for the
  // approval it was armed for.
  run crashUnloadsTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(crash)
      .then(startCeremony(1, 1))
      .then(assertion(1).fail())

  // Expiry disarms in the same step; a late arm is refused.
  run expiryTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(tick).then(tick).then(tick)
      .expect(not(s.loaded) and s.ap.get(1).st == "closed")
      .then(assertion(1).fail())

  run lateArmTest =
    init.then(approve(1, 1)).then(tick).then(tick).then(tick).then(startCeremony(1, 1))
      .then(arm(1, 1).fail())

  // The expiry boundary: an approval made at 0 with TTL 2 arms and signs at
  // time 1, but not at time 2.
  run lastTickTest =
    init.then(approve(1, 1)).then(tick).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1))
      .expect(s.asserts.size() == 1 and SAFETY)

  run expiryInstantTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(tick).then(tick)
      .expect(not(s.loaded) and s.ap.get(1).st == "closed")
      .then(assertion(1).fail())

  run armAtExpiryTest =
    init.then(approve(1, 1)).then(tick).then(tick).then(startCeremony(1, 1))
      .then(arm(1, 1).fail())

  // Relay arms only for a live ceremony carrying the approved challenge.
  run armNoCeremonyTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(cancel(1))
      .then(arm(1, 1).fail())

  run armOtherChallengeTest =
    init.then(approve(1, 1)).then(startCeremony(1, 2))
      .then(arm(1, 1).fail())

  // A late event for an earlier approval does not unload a later one.
  run lateEventTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1))
      .then(tick).then(tick)
      .expect(s.armedAp == NONE and s.pending.contains(1))
      .then(approve(2, 1)).then(startCeremony(1, 1)).then(arm(2, 1)).then(observe(1))
      .expect(s.loaded and s.armedAp == 2 and s.ap.get(1).st == "done")
      .then(assertion(1))
      .expect(s.asserts.size() == 2 and SAFETY)

  // A crash changes no approval: an open one keeps its expiry, and one
  // armed before the crash stays spent even if it never signed.
  run crashKeepsExpiryTest =
    init.then(approve(1, 1)).then(tick).then(crash).then(tick).then(startCeremony(1, 1))
      .then(arm(1, 1).fail())

  run crashSpendsArmedTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(crash)
      .then(startCeremony(1, 1))
      .then(arm(1, 1).fail())

  // oneAssertion counts two otherwise identical signatures twice.
  run identicalSignaturesTest =
    init.then(all {
      s' = { ...INIT, nAsserts: 2, asserts: Set(
        { n: 0, a: 1, ch: 1, ctr: 1, at: 0 }, { n: 1, a: 1, ch: 1, ctr: 1, at: 0 }) },
      act' = mk("assertion", 1, 1, 1),
    })
      .expect(not(oneAssertion))

  // crashedAfterAssert needs a crash: a revoke or an expiry with the event
  // unseen is not one.
  run noCrashRevokeTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1)).then(revoke)
      .expect(not(crashedAfterAssert))
      .then(crash)
      .expect(crashedAfterAssert)

  run noCrashExpiryTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(assertion(1)).then(tick).then(tick)
      .expect(s.armedAp == NONE and not(crashedAfterAssert))

  // A revoke unloads the credential and closes open approvals.
  run revokeTest =
    init.then(approve(1, 1)).then(approve(2, 2)).then(startCeremony(1, 1)).then(arm(1, 1)).then(revoke)
      .expect(not(s.loaded) and s.ap.get(2).st == "closed")
      .then(assertion(1).fail())

  // A cancelled ceremony disarms; the approval is spent.
  run cancelTest =
    init.then(approve(1, 1)).then(startCeremony(1, 1)).then(arm(1, 1)).then(cancel(1))
      .expect(not(s.loaded) and s.ap.get(1).st == "closed" and SAFETY)
      .then(startCeremony(2, 1))
      .then(arm(1, 2).fail())

  // One approval armed at a time.
  run serialTest =
    init.then(approve(1, 1)).then(approve(2, 1)).then(startCeremony(1, 1)).then(startCeremony(2, 1))
      .then(arm(1, 1))
      .then(arm(2, 2).fail())
}
