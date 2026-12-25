// -*- mode: Bluespec; -*-
/**
 * P4: the session actor in src/main.rs (`Session`), as of commit f2899d8 (issue #46 fixed).
 *
 * Owner: lane C. Version: 1. Change this model, src/p4.rs, the actor tests and
 * any affected trace in spec/p4/traces in the same pull request as any change to
 * the behaviour modelled here.
 *
 * What is modelled, one action per actor entry point:
 *   connect / disconnect     Event::Join / Event::Gone; an agent joins granted
 *   revoke                   the agent's grant or lease ends while it is connected
 *   beat                     Event::Ended: a heartbeat finds that agent's grant ended
 *   agentRequest             Session::request from agent.sock
 *   viewerRequest            Session::request from viewer.sock
 *   approverRequest          Session::request from approval.sock
 *   driverReply              Session::driver_event with a result, error or refusal
 *   doAsk                    Session::driver_event {"dispatch"} for an action the enforced
 *                            policy asks a person about (src/host.rs); doDispatch is one
 *                            it allows, or any action while it is not enforced
 *   answer                   Session::answer, from viewer.sock or approval.sock
 *   lapse                    Session::lapse: the question's time or the grant ended
 *   driverChanged            Session::driver_event {"changed":true}
 *   driverFrame              Session::driver_event with a frame
 *   restart                  a crash and Session::new on the same directory
 *
 * Abstractions: epochs and tickets are UUIDs in Rust and counters here, numbered
 * in order of first appearance. Peers are four fixed slots (two agents, one
 * viewer, one approver); a reconnect gets a new connection id, as in Rust.
 * Replies are compared by recipient and kind, not text. Status requests, acks,
 * hidden viewers, frame delivery, history and the ACP tag are not modelled, nor whether the
 * enforced policy lets a read be returned (Session::readable), which moves no
 * control, epoch or ticket; property tests in
 * src/p4.rs cover the caps (128 queued keys, 65 history entries) and malformed
 * requests the model leaves out.
 *
 * Bounds checked in CI (.github/workflows/p4.yml): `quint test` runs every
 * scenario below; `quint run` checks SAFETY on 10000 random traces of 30 steps
 * with a new seed each run; src/p4.rs replays 100 random 20-step traces, every
 * scenario and the traces in spec/p4/traces against Rust. Random simulation is
 * not exhaustive; see spec/p4/README.md for its limits.
 *
 * Liveness: the actor has no timeout. A handoff ends only when a person releases
 * control or disconnects, so "eventually the agent regains control" holds only
 * under weak fairness of viewerRequest(release) or disconnect. The client-side
 * watchdog in luau is outside this model.
 */
module p4 {
  type Control = Agent | Human(int) | Paused
  // Admitted: the action is with the driver, which has not asked to dispatch it.
  // Pending: `dispatching`, recorded when the driver asked, before any input.
  // A question a person must answer before the action in flight is dispatched.
  type Asking = NotAsked | Waiting | Approved
  type Receipt = NoReceipt | Admitted | Pending | Completed | Refused | Unknown
  type ErrKind =
    | EApprovalOnly | ENotGranted | EEpoch | ENeedsWaitingHandoff | EControllerOnly | EUnsupported
    | ENoControl | EWaitActive | EPausedOrOccupied | EBusy | EInvalidPurpose
    | EInspectBeforeWait | EInspectBeforeActing | EHumanHandback | EStaleTicket
    | ERefused | EUncertain | EControllerGone | ENoQuestion
  type Reply = Answered | Rejected(ErrKind)
  type Out = { to: int, reply: Reply }
  type DriverMsg = Action({ op: str, human: bool }) | Stream({ on: bool, epoch: int }) | Dispatch({ ok: bool }) | Wait | Again
  // `human` is the sender's role at admission, which the actor keeps (issue #46).
  // `ticket` is a ghost: the ticket spent.
  type Pend = { peer: int, epoch: int, op: str, human: bool, ticket: int }
  type Inflight = Idle | Busy(Pend)
  type Key = { peer: int, op: str, epoch: int }
  type Req = { op: str, epoch: int, fresh: bool, wait: bool, purpose: str }
  type Slots = { a1: int, a2: int, v1: int, p1: int }

  type Sess = {
    slots: Slots,
    control: Control,
    epoch: int,
    driver: int,
    parked: int,
    observed: bool,
    pending: Inflight,
    keys: List[Key],
    lastTicket: int,
    lastState: Receipt,
    lastNext: int,
    marker: bool,
    diskTicket: int,
    diskState: Receipt,
    purpose: str,
    preview: bool,
    frame: bool,
    asked: Asking,
    // Connections whose grant or lease ended. A new grant needs a new connection.
    revoked: Set[int],
    replies: List[Out],
    toDriver: List[DriverMsg],
    // Counters for fresh ids. The adapter numbers ids itself.
    conns: int,
    epochs: int,
    tickets: int,
    // Ghosts, never compared with Rust.
    inflight: int,
    maxUsed: int,
    replayed: bool,
    blindAct: bool,
    misattributed: bool,
    observedAt: int,
    // An action cut off by a crash: a person must review before the agent acts.
    review: bool,
    // An action recorded as dispatching without the freshness admission had.
    staleDispatch: bool,
    // An action admitted or dispatched for an agent no longer granted.
    ungrantedAct: bool,
    // An action the policy asks about, dispatched without an approval.
    unapproved: bool,
  }

  type Act =
    | Init
    | Connect({ who: str })
    | Disconnect({ who: str })
    | Revoke({ who: str })
    | Beat({ who: str })
    | AgentRequest({ who: str, op: str, current: bool, fresh: bool, wait: bool, purpose: str })
    | ViewerRequest({ who: str, op: str, current: bool })
    | ApproverRequest({ who: str, op: str, current: bool })
    | DriverReply({ outcome: str })
    | DriverDispatch
    | DriverAsks
    | HumanAnswer({ who: str, yes: bool, current: bool })
    | Lapse({ late: bool })
    | DriverChanged
    | DriverFrame({ current: bool })
    | Restart

  // Operations the adapter's driver advertises.
  pure val OPS = Set("inspect", "screenshot", "click", "tab", "point", "device_approval")
  pure val SLOTS = Set("a1", "a2", "v1", "p1")
  pure val AGENTS = Set("a1", "a2")
  // Repeats weight the random choice towards the common inspect-then-act path.
  pure val AGENT_OPS = ["inspect", "inspect", "click", "click", "screenshot", "tab", "handoff", "release", "device_approval"]
  pure val VIEWER_OPS = Set("take", "point", "tab", "release", "device_approval")
  pure val APPROVER_OPS = Set("device_approval", "release", "point")
  pure val PURPOSES = Set("", "authentication", "bogus")
  pure val OUTCOMES = ["ok", "ok", "error", "refused"]
  pure val NOBODY: Slots = { a1: 0, a2: 0, v1: 0, p1: 0 }

  var s: Sess
  var act: Act

  // Peers

  pure def connOf(sl: Slots, who: str): int =
    if (who == "a1") sl.a1 else if (who == "a2") sl.a2 else if (who == "v1") sl.v1 else sl.p1

  pure def setConn(sl: Slots, who: str, c: int): Slots =
    if (who == "a1") { ...sl, a1: c }
    else if (who == "a2") { ...sl, a2: c }
    else if (who == "v1") { ...sl, v1: c }
    else { ...sl, p1: c }

  pure def roleOf(sl: Slots, c: int): str =
    if (c == 0) ""
    else if (c == sl.a1 or c == sl.a2) "agent"
    else if (c == sl.v1) "viewer"
    else if (c == sl.p1) "approver"
    else ""

  pure def dropConn(sl: Slots, c: int): Slots = {
    a1: if (sl.a1 == c) 0 else sl.a1,
    a2: if (sl.a2 == c) 0 else sl.a2,
    v1: if (sl.v1 == c) 0 else sl.v1,
    p1: if (sl.p1 == c) 0 else sl.p1,
  }

  pure def isHuman(c: Control): bool = match c {
    | Human(_) => true
    | _ => false
  }

  // Session helpers, in the order of src/main.rs

  // Only connected peers receive messages.
  pure def send(st: Sess, dest: int, r: Reply): Sess =
    if (roleOf(st.slots, dest) == "") st
    else { ...st, replies: st.replies.append({ to: dest, reply: r }) }

  pure def seen(st: Sess): bool = match st.control {
    | Paused => st.preview and st.slots.v1 != 0
    | Agent => st.slots.v1 != 0
    | Human(id) => roleOf(st.slots, id) == "viewer"
  }

  pure def stream(st: Sess): Sess =
    { ...st, frame: false, toDriver: st.toDriver.append(Stream({ on: seen(st), epoch: st.epoch })) }

  // The question ends and the action it holds is refused.
  pure def unask(st: Sess): Sess =
    if (st.asked == NotAsked) st
    else { ...st, asked: NotAsked, toDriver: st.toDriver.append(Dispatch({ ok: false })) }

  pure def rotate(old: Sess): Sess =
    val st = unask(old)
    stream({ ...st, epoch: st.epochs + 1, epochs: st.epochs + 1, observed: false, keys: List() })

  // `record` keeps the ticket and drops `next`, in memory and on disk.
  pure def record(st: Sess, r: Receipt): Sess =
    { ...st, lastState: r, lastNext: 0, diskTicket: st.lastTicket, diskState: r }

  pure def change(st: Sess, ctl: Control, reason: str): Sess =
    val st1 = if (ctl == Agent) {
        val r = if (st.lastState == Pending) record(st, Unknown) else st
        { ...r, marker: false, review: false }
      } else { ...st, marker: true }
    rotate({
      ...st1,
      purpose: if (reason != "handoff") "" else st1.purpose,
      control: ctl,
      preview: reason == "handoff",
      driver: 0,
    })

  pure def admit(st: Sess, c: int, human: bool, op: str): Sess = {
    ...st,
    pending: Busy({ peer: c, epoch: st.epoch, op: op, human: human, ticket: st.lastTicket }),
    inflight: st.inflight + 1,
    ungrantedAct: st.ungrantedAct or (not(human) and c.in(st.revoked)),
    toDriver: st.toDriver.append(Action({ op: op, human: human })),
  }

  pure def release(st: Sess, c: int, role: str): Sess =
    val st1 = change(st, Agent, "handback")
    val st2 = if (role == "approver") send(st1, c, Answered) else st1
    if (st2.parked != 0) send({ ...st2, driver: st2.parked, parked: 0 }, st2.parked, Answered)
    else st2

  pure def humanRequest(st: Sess, c: int, role: str, req: Req): Sess =
    if (st.control != Human(c)) send(st, c, Rejected(ENoControl))
    else match st.pending {
      | Busy(p) =>
        if (p.peer == c and st.keys.length() < 128)
          { ...st, keys: st.keys.append({ peer: c, op: req.op, epoch: req.epoch }) }
        else send(st, c, Rejected(EWaitActive))
      | Idle =>
        if (req.op == "release") release(st, c, role) else admit(st, c, true, req.op)
    }

  pure def handoff(st: Sess, c: int, req: Req): Sess =
    if (not(req.purpose.in(Set("", "authentication", "verification", "question"))))
      send(st, c, Rejected(EInvalidPurpose))
    else if (req.wait and (st.driver != c or not(st.observed)))
      send(st, c, Rejected(EInspectBeforeWait))
    else
      val st1 = change({ ...st, parked: if (req.wait) c else st.parked, purpose: req.purpose }, Paused, "handoff")
      if (st1.parked == 0) send(st1, c, Answered) else st1

  pure def agentReq(st: Sess, c: int, req: Req): Sess =
    if (st.control != Agent or (st.driver != 0 and st.driver != c)) send(st, c, Rejected(EPausedOrOccupied))
    else if (st.pending != Idle) send(st, c, Rejected(EBusy))
    else if (req.op == "handoff") handoff(st, c, req)
    else if (req.op != "inspect" and not(st.observed)) send(st, c, Rejected(EInspectBeforeActing))
    else if (req.op == "release") send(st, c, Rejected(EHumanHandback))
    else
      val st1 = { ...st, driver: c }
      if (req.op.in(Set("inspect", "screenshot"))) admit(st1, c, false, req.op)
      // The driver stays claimed by a stale ticket, as in Rust.
      else if (not(req.fresh) or st1.lastNext == 0) send(st1, c, Rejected(EStaleTicket))
      else
        val spent = {
          ...st1,
          lastTicket: st1.lastNext,
          maxUsed: if (st1.lastNext > st1.maxUsed) st1.lastNext else st1.maxUsed,
          replayed: st1.replayed or st1.lastNext <= st1.maxUsed,
          blindAct: st1.blindAct or not(st1.observed and st1.observedAt == st1.epoch),
        }
        admit(record(spent, Admitted), c, false, req.op)

  pure def afterApproval(st: Sess, c: int, role: str, req: Req): Sess =
    val human = role != "agent"
    if (human and req.op == "take" and not(isHuman(st.control))) change(st, Human(c), "takeover")
    else if (req.op.in(Set("device_approval", "check_resume")) and (not(human) or st.control != Human(c)))
      send(st, c, Rejected(EControllerOnly))
    else if (not(req.op.in(Set("handoff", "release"))) and not(req.op.in(OPS)))
      send(st, c, Rejected(EUnsupported))
    else if (human) humanRequest(st, c, role, req)
    else agentReq(st, c, req)

  pure def request(st: Sess, c: int, req: Req): Sess =
    val role = roleOf(st.slots, c)
    val approver = role == "approver"
    if (role == "") st
    else if (approver and not(req.op.in(Set("status", "device_approval", "release"))))
      send(st, c, Rejected(EApprovalOnly))
    else if (role == "agent" and c.in(st.revoked)) send(st, c, Rejected(ENotGranted))
    else if (req.epoch != st.epoch) send(st, c, Rejected(EEpoch))
    else if (approver and req.op == "device_approval" and st.control != Human(c))
      if (st.control != Paused or st.pending != Idle or st.parked == 0)
        send(st, c, Rejected(ENeedsWaitingHandoff))
      else afterApproval(change(st, Human(c), "approval"), c, role, req)
    else afterApproval(st, c, role, req)

  pure def driverReply(st: Sess, outcome: str): Sess = match st.pending {
    | Idle => st
    | Busy(p) =>
      val st0 = { ...st, pending: Idle, inflight: st.inflight - 1, asked: NotAsked }
      // The sender's role as admitted: a person who has since left is still a person.
      val human = p.human
      val mutation = st0.lastState.in(Set(Admitted, Pending)) and not(human) and not(p.op.in(Set("inspect", "screenshot")))
      // Refused only before dispatching; after it, only Completed or Unknown.
      // A driver that finishes without asking to dispatch broke protocol: Unknown.
      val outcomeOf =
        if (st0.lastState == Admitted) (if (outcome != "ok") Refused else Unknown)
        else if (outcome != "ok") Unknown else Completed
      // The caller hears what the receipt says: a refusal only if nothing was
      // dispatched, and never success for Unknown.
      val failed = outcome != "ok" or (mutation and outcomeOf == Unknown)
      val refused = outcome == "refused" and st0.epoch == p.epoch and (not(mutation) or outcomeOf == Refused)
      val st1 =
        if (mutation)
          { ...record(st0, outcomeOf), misattributed: st0.misattributed or p.human }
        else st0
      val st2 =
        // A refused screenshot leaves the last snapshot's refs good.
        if (refused) send({ ...st1, observed: st1.observed and p.op == "screenshot" }, p.peer, Rejected(ERefused))
        else if (failed or st1.epoch != p.epoch) send({ ...st1, observed: false }, p.peer, Rejected(EUncertain))
        else
          val st3 = if (human) st1 else {
            ...st1,
            observed: st1.observed or p.op == "inspect",
            observedAt: if (p.op == "inspect") st1.epoch else st1.observedAt,
            lastNext: st1.tickets + 1,
            tickets: st1.tickets + 1,
          }
          val st4 = if (p.op.in(Set("tab", "close"))) rotate(st3) else st3
          send(st4, p.peer, Answered)
      if (st2.keys.length() == 0) st2
      else
        val k = st2.keys.head()
        request({ ...st2, keys: st2.keys.tail() }, k.peer,
          { op: k.op, epoch: k.epoch, fresh: false, wait: false, purpose: "" })
  }

  // The driver asks before an agent action's first input. Dispatching needs the
  // freshness admission had: the agent granted, and in control under the
  // action's epoch.
  pure def fresh(st: Sess, p: Pend): bool =
    p.epoch == st.epoch and st.control == Agent and not(p.peer.in(st.revoked))

  pure def driverDispatch(st0: Sess): Sess = match st0.pending {
    | Idle => st0
    | Busy(p) =>
      val st = { ...st0, asked: NotAsked }
      val ok = fresh(st, p)
      val st1 = if (ok) record(st, Pending) else st
      // Written apart from `ok`, so a weaker guard shows here.
      val stale = st1.lastState == Pending and not(p.epoch == st.epoch and st.control == Agent)
      { ...st1, toDriver: st1.toDriver.append(Dispatch({ ok: ok })), staleDispatch: st1.staleDispatch or stale,
        ungrantedAct: st1.ungrantedAct or (st1.lastState == Pending and p.peer.in(st.revoked)) }
  }

  // The same for an action the policy asks about: the first time it waits,
  // and once approved it is dispatched like any other, if still fresh.
  pure def driverAsks(st: Sess): Sess = match st.pending {
    | Idle => st
    | Busy(p) =>
      if (fresh(st, p) and st.asked == NotAsked)
        { ...st, asked: Waiting, toDriver: st.toDriver.append(Wait) }
      else if (fresh(st, p) and st.asked == Waiting) unask(st)
      else
        val st1 = driverDispatch(st)
        { ...st1, unapproved: st1.unapproved or (st1.lastState == Pending and st.asked != Approved) }
  }

  // A person answers. It takes no control, and only lets the driver ask again.
  pure def answer(st: Sess, c: int, yes: bool, current: bool): Sess =
    if (not(current)) send(st, c, Rejected(EEpoch))
    else if (st.asked != Waiting) send(st, c, Rejected(ENoQuestion))
    else if (yes) send({ ...st, asked: Approved, toDriver: st.toDriver.append(Again) }, c, Answered)
    else send(unask(st), c, Answered)

  pure def lapse(st: Sess, late: bool): Sess = match st.pending {
    | Idle => st
    | Busy(p) => if (late or p.peer.in(st.revoked)) unask(st) else st
  }

  pure def join(st: Sess, who: str): Sess =
    val c = st.conns + 1
    val st1 = { ...st, conns: c, slots: setConn(st.slots, who, c) }
    if (who == "v1" and not(st1.frame)) stream(st1) else st1

  pure def gone(st: Sess, c: int): Sess =
    val wasViewer = roleOf(st.slots, c) == "viewer"
    val st1 = { ...st, slots: dropConn(st.slots, c) }
    val st2 =
      if (st1.parked != c) st1
      else
        val cleared = { ...st1, parked: 0 }
        match cleared.control {
          | Human(o) => if (roleOf(cleared.slots, o) == "approver") change(cleared, Paused, "disconnect") else cleared
          | _ => cleared
        }
    if (st2.control == Human(c))
      val st3 = if (st2.parked != 0) send({ ...st2, parked: 0 }, st2.parked, Rejected(EControllerGone)) else st2
      change(st3, Paused, "disconnect")
    else if (st2.driver == c) rotate({ ...st2, driver: 0 })
    else if (wasViewer and st2.slots.v1 == 0) stream(st2)
    else st2

  // The heartbeat found the grant ended. An action or read in flight finishes
  // and is reported first; otherwise the connection closes. Rust also keeps a
  // waiting handoff, and an observing agent, when only the lease ran out:
  // `revoke` here ends the grant, so the model has no such case.
  pure def ended(st: Sess, c: int): Sess = match st.pending {
    | Busy(p) => if (p.peer == c) st else gone(st, c)
    | Idle => gone(st, c)
  }

  // A new Session on the same directory. Only the operation log and the marker
  // survive. An action cut off in dispatching (Pending) becomes Unknown at once,
  // and the marker keeps the agent out until a person reviews.
  pure def restartF(st: Sess): Sess = {
    val cut = st.diskState == Pending
    val receipt = if (cut) Unknown else if (st.diskState == Admitted) Refused else st.diskState
    {
    ...st,
    slots: NOBODY,
    control: if (st.marker or cut) Paused else Agent,
    marker: st.marker or cut,
    review: st.review or cut,
    diskState: receipt,
    epoch: st.epochs + 1,
    epochs: st.epochs + 1,
    driver: 0,
    parked: 0,
    observed: false,
    pending: Idle,
    keys: List(),
    frame: false,
    lastTicket: st.diskTicket,
    lastState: receipt,
    lastNext: 0,
    purpose: "",
    preview: false,
    asked: NotAsked,
    inflight: 0,
    }
  }

  pure def begin(st: Sess): Sess = { ...st, replies: List(), toDriver: List() }

  pure val INITIAL: Sess = {
    slots: NOBODY, control: Agent, epoch: 1, driver: 0, parked: 0, observed: false,
    pending: Idle, keys: List(), lastTicket: 0, lastState: NoReceipt, lastNext: 0,
    marker: false, diskTicket: 0, diskState: NoReceipt, purpose: "", preview: false,
    frame: false, replies: List(), toDriver: List(), conns: 0, epochs: 1, tickets: 0,
    inflight: 0, maxUsed: 0, replayed: false, blindAct: false, misattributed: false,
    observedAt: 0, review: false, staleDispatch: false, revoked: Set(), ungrantedAct: false,
    asked: NotAsked, unapproved: false,
  }

  // Actions. Each sets `act`, which the adapter reads to replay the step.

  action init = all { s' = INITIAL, act' = Init }

  action doConnect(who: str): bool = all {
    connOf(s.slots, who) == 0,
    s' = join(begin(s), who),
    act' = Connect({ who: who }),
  }

  action doDisconnect(who: str): bool = all {
    connOf(s.slots, who) != 0,
    s' = gone(begin(s), connOf(s.slots, who)),
    act' = Disconnect({ who: who }),
  }

  action doRevoke(who: str): bool = all {
    who.in(AGENTS),
    connOf(s.slots, who) != 0,
    s' = { ...begin(s), revoked: s.revoked.union(Set(connOf(s.slots, who))) },
    act' = Revoke({ who: who }),
  }

  action doBeat(who: str): bool = all {
    who.in(AGENTS),
    connOf(s.slots, who) != 0,
    connOf(s.slots, who).in(s.revoked),
    s' = ended(begin(s), connOf(s.slots, who)),
    act' = Beat({ who: who }),
  }

  pure def epochFor(st: Sess, current: bool): int = if (current) st.epoch else -1

  action doAgent(who: str, op: str, current: bool, fresh: bool, wait: bool, purpose: str): bool = all {
    who.in(AGENTS),
    connOf(s.slots, who) != 0,
    s' = request(begin(s), connOf(s.slots, who),
      { op: op, epoch: epochFor(s, current), fresh: fresh, wait: wait, purpose: purpose }),
    act' = AgentRequest({ who: who, op: op, current: current, fresh: fresh, wait: wait, purpose: purpose }),
  }

  action doViewer(op: str, current: bool): bool = all {
    s.slots.v1 != 0,
    s' = request(begin(s), s.slots.v1, { op: op, epoch: epochFor(s, current), fresh: false, wait: false, purpose: "" }),
    act' = ViewerRequest({ who: "v1", op: op, current: current }),
  }

  action doApprover(op: str, current: bool): bool = all {
    s.slots.p1 != 0,
    s' = request(begin(s), s.slots.p1, { op: op, epoch: epochFor(s, current), fresh: false, wait: false, purpose: "" }),
    act' = ApproverRequest({ who: "p1", op: op, current: current }),
  }

  action doReply(outcome: str): bool = all {
    s.pending != Idle,
    s' = driverReply(begin(s), outcome),
    act' = DriverReply({ outcome: outcome }),
  }

  // Enabled while an agent mutation waits to dispatch, as the driver would ask.
  action doDispatch = all {
    s.lastState == Admitted,
    s.pending != Idle,
    s' = driverDispatch(begin(s)),
    act' = DriverDispatch,
  }

  action doAsk = all {
    s.lastState == Admitted,
    s.pending != Idle,
    s' = driverAsks(begin(s)),
    act' = DriverAsks,
  }

  action doAnswer(who: str, yes: bool, current: bool): bool = all {
    who.in(Set("v1", "p1")),
    connOf(s.slots, who) != 0,
    s' = answer(begin(s), connOf(s.slots, who), yes, current),
    act' = HumanAnswer({ who: who, yes: yes, current: current }),
  }

  action doLapse(late: bool): bool = all {
    s.asked != NotAsked,
    s' = lapse(begin(s), late),
    act' = Lapse({ late: late }),
  }

  action driverChanged = all { s' = rotate(begin(s)), act' = DriverChanged }

  action doFrame(current: bool): bool = all {
    s' = if (current and seen(s)) { ...begin(s), frame: true } else begin(s),
    act' = DriverFrame({ current: current }),
  }

  action restart = all { s' = restartF(begin(s)), act' = Restart }

  action connect = { nondet who = SLOTS.oneOf() doConnect(who) }
  action disconnect = { nondet who = SLOTS.oneOf() doDisconnect(who) }
  action revoke = { nondet who = AGENTS.oneOf() doRevoke(who) }
  action beat = { nondet who = AGENTS.oneOf() doBeat(who) }
  action agentRequest = {
    nondet who = AGENTS.oneOf()
    nondet pick = 0.to(AGENT_OPS.length() - 1).oneOf()
    // Stale epochs and tickets one time in four, so traces reach deep states.
    nondet roll = 1.to(4).oneOf()
    nondet roll2 = 1.to(4).oneOf()
    nondet wait = Bool.oneOf()
    nondet purpose = PURPOSES.oneOf()
    doAgent(who, AGENT_OPS[pick], roll > 1, roll2 > 1, wait, purpose)
  }
  action viewerRequest = {
    nondet op = VIEWER_OPS.oneOf()
    nondet roll = 1.to(4).oneOf()
    doViewer(op, roll > 1)
  }
  action approverRequest = {
    nondet op = APPROVER_OPS.oneOf()
    nondet roll = 1.to(4).oneOf()
    doApprover(op, roll > 1)
  }
  action driverReplyAny = { nondet pick = 0.to(OUTCOMES.length() - 1).oneOf() doReply(OUTCOMES[pick]) }
  action answerAny = {
    nondet who = Set("v1", "p1").oneOf()
    nondet yes = Bool.oneOf()
    nondet roll = 1.to(4).oneOf()
    all { s.asked != NotAsked or roll == 1, doAnswer(who, yes, roll < 4) }
  }
  action lapse_ = { nondet late = Bool.oneOf() doLapse(late) }
  action driverFrame = { nondet roll = 1.to(4).oneOf() doFrame(roll > 1) }

  // Repeated alternatives are chosen more often by the simulator.
  action step = any {
    connect,
    disconnect,
    revoke,
    beat,
    agentRequest,
    agentRequest,
    agentRequest,
    viewerRequest,
    approverRequest,
    driverReplyAny,
    driverReplyAny,
    doDispatch,
    doDispatch,
    doAsk,
    doAsk,
    answerAny,
    answerAny,
    lapse_,
    driverChanged,
    driverFrame,
    restart,
  }

  // Safety properties (named in docs/SEAM.md for P4)

  // At most one admitted driver action is outstanding.
  val oneInFlight = s.inflight <= 1
  // A ticket admits at most one mutation, even across lost replies and restarts.
  val noReplay = not(s.replayed)
  // An agent mutates only after inspecting under the current epoch.
  val inspectBeforeAct = not(s.blindAct)
  // `observed` is only ever granted under the epoch it was earned in.
  val observedThisEpoch = s.observed implies s.observedAt == s.epoch
  // Takeover changes ownership at once; an agent action admitted before it can
  // finish, but under a stale epoch, so it cannot report success.
  val takeoverWaits = match s.pending {
    | Busy(p) => (not(p.human) and s.control != Agent) implies p.epoch != s.epoch
    | Idle => true
  }
  // A waiting agent is parked only while a person holds the browser.
  val parkedNotUnderAgent = s.parked != 0 implies s.control != Agent
  // An approver controls only while it serves a waiting agent.
  val approverHoldsOnlyForWaiter = match s.control {
    | Human(c) => roleOf(s.slots, c) == "approver" implies s.parked != 0
    | _ => true
  }
  // A mutation cut off by a crash keeps the agent out until a person reviews.
  val crashPauses = s.review implies s.control != Agent
  // A receipt is Admitted or Pending only while its action is with the driver:
  // a restart leaves Refused or Unknown (SEAM Action lifecycle).
  val unfinishedInFlight = s.lastState.in(Set(Admitted, Pending)) implies s.pending != Idle
  // The paused marker is never left behind under agent control.
  val markerOnlyWhenNotAgent = s.control == Agent implies not(s.marker)

  // Dispatching is recorded only for the agent in control under the action's
  // epoch (SEAM, P6).
  val dispatchFresh = not(s.staleDispatch)
  // An agent whose grant or lease ended starts nothing and dispatches nothing
  // (SEAM C5). What it dispatched before may finish.
  val revokedNeverActs = not(s.ungrantedAct)
  // Only an agent's action not yet dispatched waits for a person, and only
  // while it could still be dispatched: a new epoch ends the question.
  val questionFresh = s.asked != NotAsked implies (s.lastState == Admitted and s.control == Agent and
    (match s.pending {
      | Busy(p) => not(p.human) and p.epoch == s.epoch
      | Idle => false
    }))
  // What the policy asks about is dispatched only once a person approved it.
  val approvedFirst = not(s.unapproved)
  // Memory and disk agree on the receipt.
  val receiptDurable = s.lastState == s.diskState and s.lastTicket == s.diskTicket
  // A receipt is written only from the outcome of an agent's own action, even when
  // a person with an input in flight disconnects before the reply (issue #46).
  val receiptAttributed = not(s.misattributed)

  val SAFETY = and {
    oneInFlight, noReplay, inspectBeforeAct, observedThisEpoch, takeoverWaits,
    parkedNotUnderAgent, approverHoldsOnlyForWaiter, crashPauses, unfinishedInFlight, markerOnlyWhenNotAgent, dispatchFresh,
    revokedNeverActs, questionFresh, approvedFirst,
    receiptDurable, receiptAttributed,
  }

  // Bounded windows (README, Bounded checks): `quint verify` checks SAFETY over
  // every trace of a few steps from states next to the races, under a step
  // relation of the actions that matter there.
  //
  // The two window states, written out so that Apalache need not inline
  // the actions that reach them. admittedWindowTest and cutWindowTest reach
  // each exactly.
  //
  // ADMITTED: a1 and v1 joined; a1 inspected, then clicked, and the click
  // is with the driver, which has not yet asked to dispatch.
  pure val ADMITTED: Sess = {
    slots: { a1: 1, a2: 0, v1: 2, p1: 0 }, control: Agent, epoch: 1, driver: 1, parked: 0,
    observed: true, pending: Busy({ peer: 1, epoch: 1, op: "click", human: false, ticket: 1 }),
    keys: List(), lastTicket: 1, lastState: Admitted, lastNext: 0, marker: false,
    diskTicket: 1, diskState: Admitted, purpose: "", preview: false, frame: false,
    replies: List(), toDriver: List(Action({ op: "click", human: false })),
    conns: 2, epochs: 1, tickets: 1,
    inflight: 1, maxUsed: 1, replayed: false, blindAct: false, misattributed: false,
    observedAt: 1, review: false, staleDispatch: false, revoked: Set(), ungrantedAct: false,
    asked: NotAsked, unapproved: false,
  }

  // CUT: from ADMITTED the driver dispatched the click, then Relay restarted.
  pure val CUT: Sess = {
    slots: NOBODY, control: Paused, epoch: 2, driver: 0, parked: 0,
    observed: false, pending: Idle,
    keys: List(), lastTicket: 1, lastState: Unknown, lastNext: 0, marker: true,
    diskTicket: 1, diskState: Unknown, purpose: "", preview: false, frame: false,
    replies: List(), toDriver: List(),
    conns: 2, epochs: 2, tickets: 1,
    inflight: 0, maxUsed: 1, replayed: false, blindAct: false, misattributed: false,
    observedAt: 1, review: true, staleDispatch: false, revoked: Set(), ungrantedAct: false,
    asked: NotAsked, unapproved: false,
  }

  action initAdmitted = all { s' = ADMITTED, act' = Init }
  action initCut = all { s' = CUT, act' = Init }

  action windowStep = any {
    nondet who = Set("a1", "v1").oneOf()
    any { doConnect(who), doDisconnect(who) },
    doRevoke("a1"),
    doBeat("a1"),
    nondet op = Set("inspect", "click").oneOf()
    nondet current = Bool.oneOf()
    doAgent("a1", op, current, true, false, ""),
    nondet op = Set("take", "release").oneOf()
    doViewer(op, true),
    driverReplyAny,
    doDispatch,
    doAsk,
    nondet yes = Bool.oneOf()
    doAnswer("v1", yes, true),
    doLapse(true),
    driverChanged,
    restart,
  }

  // Scenarios. Each is replayed against Rust by src/p4.rs.

  run admittedWindowTest =
    init
      .then(doConnect("a1")).then(doConnect("v1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .expect(s == ADMITTED)

  run cutWindowTest =
    admittedWindowTest.then(doDispatch).then(restart)
      .expect(s == CUT and s.review and s.lastState == Unknown)

  // A tab change before the driver asks: the epoch moved, so no dispatch.
  run tabChangeBeforeDispatchTest =
    admittedWindowTest.then(driverChanged).then(doDispatch)
      .expect(s.toDriver == List(Dispatch({ ok: false })) and s.lastState == Admitted)
      .then(doReply("refused"))
      .expect(s.lastState == Refused)

  // The very next action after a revoke is refused; a new grant takes a new
  // connection.
  run revokeRefusesNextActionTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doRevoke("a1"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(ENotGranted) }) and s.pending == Idle and s.toDriver == List())
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(ENotGranted) }))
      .then(doAgent("a1", "handoff", true, false, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(ENotGranted) }) and s.control == Agent)
      .then(doDisconnect("a1")).then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .expect(s.pending != Idle)

  // Revoked after admission, before the driver asks: nothing is dispatched.
  run revokeBeforeDispatchTest =
    admittedWindowTest.then(doRevoke("a1")).then(doDispatch)
      .expect(s.toDriver == List(Dispatch({ ok: false })) and s.lastState == Admitted)
      .then(doReply("refused"))
      .expect(s.lastState == Refused and s.replies == List({ to: 1, reply: Rejected(ERefused) }))

  // Revoked after dispatching: the action finishes and is reported, though
  // heartbeats come meanwhile; the next one closes the connection.
  run revokeAfterDispatchTest =
    admittedWindowTest.then(doDispatch).then(doRevoke("a1")).then(doBeat("a1")).then(doReply("ok"))
      .expect(s.lastState == Completed and s.replies == List({ to: 1, reply: Answered }))
      .then(doAgent("a1", "click", true, true, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(ENotGranted) }))
      .then(doBeat("a1"))
      .expect(s.slots.a1 == 0 and s.driver == 0)

  // Revoked while its handoff waits: the connection closes, and the person
  // keeps the page.
  run revokeWhileWaitingTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "handoff", true, false, true, "question"))
      .then(doRevoke("a1")).then(doBeat("a1"))
      .expect(s.slots.a1 == 0 and s.parked == 0 and s.control == Paused)

  // After dispatching, a refusal is uncertain, in the receipt and the reply.
  run refusedAfterDispatchTest =
    admittedWindowTest.then(doDispatch).then(doReply("refused"))
      .expect(s.lastState == Unknown and s.replies == List({ to: 1, reply: Rejected(EUncertain) }))

  // A driver that never asked to dispatch cannot report success.
  run okWithoutDispatchTest =
    admittedWindowTest.then(doReply("ok"))
      .expect(s.lastState == Unknown and s.replies == List({ to: 1, reply: Rejected(EUncertain) }))

  // The policy asks: the action waits, a person approves, the driver looks
  // again and asks once more, and only then is it dispatched.
  run approvedActionTest =
    admittedWindowTest.then(doAsk)
      .expect(s.toDriver == List(Wait) and s.asked == Waiting and s.lastState == Admitted)
      .then(doAnswer("v1", true, false))
      .expect(s.replies == List({ to: 2, reply: Rejected(EEpoch) }))
      .then(doAnswer("v1", true, true))
      .expect(s.toDriver == List(Again) and s.lastState == Admitted and s.control == Agent)
      .then(doAnswer("v1", true, true))
      .expect(s.replies == List({ to: 2, reply: Rejected(ENoQuestion) }))
      .then(doAsk)
      .expect(s.toDriver == List(Dispatch({ ok: true })) and s.asked == NotAsked and s.lastState == Pending)
      .then(doReply("ok"))
      .expect(s.lastState == Completed)

  // A no, silence, or asking again without an answer: nothing is dispatched.
  run unapprovedActionTest =
    admittedWindowTest.then(doAsk).then(doAnswer("v1", false, true))
      .expect(s.toDriver == List(Dispatch({ ok: false })) and s.asked == NotAsked)
      .then(doReply("refused"))
      .expect(s.lastState == Refused and s.replies == List({ to: 1, reply: Rejected(ERefused) }))
      .then(doAgent("a1", "inspect", true, false, false, "")).then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doAsk).then(doLapse(false))
      .expect(s.asked == Waiting and s.toDriver == List())
      .then(doLapse(true))
      .expect(s.asked == NotAsked and s.toDriver == List(Dispatch({ ok: false })))
      .then(doAsk).then(doAsk)
      .expect(s.asked == NotAsked and s.lastState == Admitted and s.toDriver == List(Dispatch({ ok: false })))

  // An approval is void once a person takes over, and once the grant ends.
  run approvalVoidTest =
    admittedWindowTest.then(doAsk).then(doAnswer("v1", true, true)).then(doViewer("take", true))
      .expect(s.asked == NotAsked and s.toDriver == List(Dispatch({ ok: false }), Stream({ on: true, epoch: 2 })))
      .then(doReply("refused"))
      .then(doViewer("release", true))
      .then(doAgent("a1", "inspect", true, false, false, "")).then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doAsk).then(doAnswer("v1", true, true)).then(doRevoke("a1")).then(doAsk)
      .expect(s.toDriver == List(Dispatch({ ok: false })) and s.lastState == Admitted and s.asked == NotAsked)

  // The agent leaves while a person is asked: the question goes with it.
  run askerLeavesTest =
    admittedWindowTest.then(doAsk).then(doDisconnect("a1"))
      .expect(s.asked == NotAsked and s.toDriver.head() == Dispatch({ ok: false }))
      .then(doAnswer("v1", true, true))
      .expect(s.replies == List({ to: 2, reply: Rejected(ENoQuestion) }))

  run takeoverTest =
    init
      .then(doConnect("a1")).then(doConnect("v1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doViewer("take", true))
      .then(doViewer("point", true))
      .expect(s.replies == List({ to: 2, reply: Rejected(EWaitActive) }))
      .then(doReply("ok"))
      .expect(s.replies == List({ to: 1, reply: Rejected(EUncertain) }) and not(s.observed))
      .then(doViewer("point", true))
      .expect(s.toDriver == List(Action({ op: "point", human: true })))

  run handbackInspectOnlyTest =
    init
      .then(doConnect("a1")).then(doConnect("v1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "handoff", true, false, false, "question"))
      .then(doViewer("take", true))
      .then(doViewer("release", true))
      .expect(s.control == Agent and not(s.observed))
      .then(doAgent("a1", "click", false, true, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(EEpoch) }))
      .then(doAgent("a1", "click", true, true, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(EInspectBeforeActing) }))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .expect(s.pending != Idle)

  run staleTicketTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doDispatch)
      .then(doReply("error"))
      .expect(s.lastState == Unknown and s.lastNext == 0)
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, false, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(EStaleTicket) }) and s.driver == 1)
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doReply("refused"))
      .expect(s.lastState == Refused and s.lastTicket == 2)

  run crashUnknownReceiptTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doDispatch)
      .then(restart)
      .expect(s.control == Paused and s.marker and s.review and s.lastState == Unknown and s.lastTicket == 1)
      .then(restart)
      .expect(s.control == Paused and s.lastState == Unknown)
      .then(doConnect("v1"))
      .then(doViewer("take", true))
      .then(doViewer("release", true))
      .expect(s.control == Agent and not(s.review) and s.lastState == Unknown and s.lastTicket == 1)

  // Cut off before the driver asked to dispatch: nothing reached the page, so a
  // restart refuses it and the agent keeps control.
  run crashBeforeDispatchTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .expect(s.lastState == Admitted)
      .then(restart)
      .expect(s.control == Agent and not(s.review) and s.lastState == Refused and s.lastTicket == 1)

  // A takeover before the driver asks: dispatching is refused, so is the action.
  run takeoverBeforeDispatchTest =
    init
      .then(doConnect("a1")).then(doConnect("v1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doViewer("take", true))
      .then(doDispatch)
      .expect(s.toDriver == List(Dispatch({ ok: false })) and s.lastState == Admitted)
      .then(doReply("refused"))
      .expect(s.lastState == Refused and s.replies == List({ to: 1, reply: Rejected(EUncertain) }))

  run approverFlowTest =
    init
      .then(doConnect("a1")).then(doConnect("p1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doApprover("device_approval", true))
      .expect(s.replies == List({ to: 2, reply: Rejected(ENeedsWaitingHandoff) }))
      .then(doAgent("a1", "handoff", true, false, true, "authentication"))
      .expect(s.parked == 1 and s.replies == List())
      .then(doApprover("device_approval", true))
      .expect(s.control == Human(2) and s.toDriver.length() == 2)
      .then(doReply("ok"))
      .then(doApprover("release", true))
      .expect(s.control == Agent and s.driver == 1 and s.replies == List(
        { to: 2, reply: Answered }, { to: 1, reply: Answered }))

  // Two agent mutations succeed, each spending the ticket the last reply issued. A stale
  // agent resubmits the spent ticket (the adapter sends the real one) and is refused,
  // before and after a restart.
  run successfulMutationTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doDispatch)
      .then(doReply("ok"))
      .expect(s.lastState == Completed and s.lastTicket == 1 and s.lastNext == 2 and s.observed)
      .then(doAgent("a1", "click", true, true, false, ""))
      .expect(s.lastState == Admitted and s.lastTicket == 2)
      .then(doDispatch)
      .expect(s.lastState == Pending and s.toDriver == List(Dispatch({ ok: true })))
      .then(doReply("ok"))
      .expect(s.lastState == Completed and s.lastTicket == 2 and s.lastNext == 3)
      .then(doAgent("a1", "click", true, false, false, ""))
      .expect(s.replies == List({ to: 1, reply: Rejected(EStaleTicket) }) and s.pending == Idle)
      .then(restart)
      .expect(s.control == Agent and s.lastState == Completed and s.lastNext == 0)
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, false, false, ""))
      .expect(s.replies == List({ to: 2, reply: Rejected(EStaleTicket) }) and s.lastTicket == 2)
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doDispatch)
      .then(doReply("ok"))
      .expect(s.lastState == Completed and s.lastTicket == 4)

  // A controlling person's inputs queue behind the one in flight and drain in order,
  // one per driver reply; a tab switch then rotates the epoch.
  run queuedInputDrainTest =
    init
      .then(doConnect("v1"))
      .then(doViewer("take", true))
      .then(doViewer("point", true))
      .expect(s.toDriver == List(Action({ op: "point", human: true })))
      .then(doViewer("point", true))
      .then(doViewer("tab", true))
      .expect(s.keys.length() == 2 and s.replies == List())
      .then(doReply("ok"))
      .expect(s.keys.length() == 1 and s.toDriver == List(Action({ op: "point", human: true }))
        and s.replies == List({ to: 1, reply: Answered }))
      .then(doReply("ok"))
      .expect(s.keys.length() == 0 and s.toDriver == List(Action({ op: "tab", human: true })))
      .then(doReply("ok"))
      .expect(s.keys.length() == 0 and s.pending == Idle and s.epoch == 3 and s.control == Human(1))

  // Regression for issue #46: a person's point whose sender left before the reply
  // leaves the crashed agent click's receipt as the restart left it.
  run departedViewerReceiptTest =
    init
      .then(doConnect("a1"))
      .then(doAgent("a1", "inspect", true, false, false, ""))
      .then(doReply("ok"))
      .then(doAgent("a1", "click", true, true, false, ""))
      .then(doDispatch)
      .then(restart)
      .then(doConnect("v1"))
      .then(doViewer("take", true))
      .then(doViewer("point", true))
      .then(doDisconnect("v1"))
      .then(doReply("ok"))
      .expect(receiptAttributed and s.lastState == Unknown and s.lastTicket == 1 and receiptDurable)
}
