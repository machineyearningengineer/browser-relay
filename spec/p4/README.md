# P4: the session actor

[p4.qnt](p4.qnt) is a Quint model of `Session` in [src/main.rs](../../src/main.rs) as it
behaves today: control, epochs, tickets, receipts, takeover, handoff, the approval
endpoint, disconnects and crashes. It is P4 in latch's `docs/SEAM.md`.

- **Owner:** lane C. **Version:** 1.
- **Rule:** a pull request that changes modelled behaviour updates `p4.qnt`,
  [src/p4.rs](../../src/p4.rs), the actor tests and every saved trace in
  [traces](traces) that the change affects, together. A saved trace that no longer
  replays is regenerated from its scenario in the same pull request, or removed with
  the reason in the description. Lanes G and H2 own their changes to it.

## Properties

`SAFETY` in the model, checked on every state of 10000 random traces by `quint run`
(the scenarios assert their own outcomes, not `SAFETY`):

| Property | Meaning |
|---|---|
| `oneInFlight` | At most one admitted driver action is outstanding. |
| `noReplay` | A ticket admits at most one mutation, across lost replies and restarts. |
| `inspectBeforeAct` | An agent mutates only after inspecting under the current epoch. |
| `observedThisEpoch` | Inspection counts only in the epoch it happened in. |
| `takeoverWaits` | Takeover changes ownership at once; an agent action admitted before it finishes under a stale epoch and cannot report success. |
| `parkedNotUnderAgent` | A waiting agent is parked only while a person holds the browser. |
| `approverHoldsOnlyForWaiter` | The approval endpoint holds control only for a waiting agent. |
| `crashPauses` | After a restart cut off a dispatched action, the agent stays out until a person hands back. A restart turns a dispatched action `Unknown` and sets the paused marker before writing it, and an admitted one never dispatched `Refused`. |
| `unfinishedInFlight` | A receipt is `Admitted` or `Pending` only while its action is with the driver. `Admitted` becomes `Pending` only when the driver asks to dispatch under the action's epoch with the agent in control. |
| `markerOnlyWhenNotAgent` | The paused marker is never left behind under agent control. |
| `receiptDurable` | Memory and disk agree on the receipt. |
| `receiptAttributed` | A receipt is written only from an agent's own action, even when a person with an input in flight disconnects before the reply. |

`receiptAttributed` was a known violation until issue #46 was fixed: a person who
disconnected with an input in flight was treated as an agent, and their outcome
overwrote a crashed agent action's receipt. The actor now keeps the sender's role from
admission. Scenario `departedViewerReceiptTest` and the saved trace
[traces/departedViewerReceiptTest.itf.json](traces/departedViewerReceiptTest.itf.json)
pin the fix against Rust: the receipt stays as the restart left it, `Unknown`. Since the
operation log (lane G), a restart turns a cut-off action `Unknown` at once, so a pending
receipt can no longer meet a person's input; the trace still guards the attribution.

Liveness: the actor has no timeout, so "the agent eventually regains control" holds
only under weak fairness of a person's release or disconnect. The model states this
and does not check it.

## Checks

| Check | Where | Bound |
|---|---|---|
| Scenarios | `quint test` | 10 named runs, including a crash and a takeover before dispatch, including two successful mutations with a spent ticket resubmitted before and after a restart, and queued inputs draining |
| Safety by simulation | `quint run --invariant SAFETY` | 10000 random traces of 30 steps, new seed each run |
| Trace replay against Rust | `cargo test --features p4` (Quint Connect) | 100 random traces of 20 steps, every scenario, every saved trace |
| Actor properties | `cargo test --features p4` (proptest) | 1000 random scripts of up to 60 lines, plus caps, tickets, purposes and backpressure |
| Fuzzing | `sh scripts/formal-tools.sh fuzz-run 60` | 60 seconds from [fuzz/seeds](../../fuzz/seeds) |

All of them run in [.github/workflows/p4.yml](../../.github/workflows/p4.yml). To run
them locally:

```sh
sh scripts/formal-tools.sh quint            # pinned Quint, evaluator, Apalache, Java 21
eval "$(sh scripts/formal-tools.sh env)"
quint typecheck spec/p4/p4.qnt
quint test spec/p4/p4.qnt
quint run spec/p4/p4.qnt --invariant SAFETY --max-steps 30 --max-samples 10000 --n-threads 4
cargo test --locked --features p4 p4::
sh scripts/formal-tools.sh fuzz-run 60      # pinned nightly and cargo-fuzz
```

Set `P4_SEED`, `P4_TRACES`, `P4_STEPS` or `P4_CASES` to change the Rust replay and
property bounds. A failing `quint run` prints the seed that reproduces it.

## How replay maps the model to Rust

Each model action is one call in [src/p4.rs](../../src/p4.rs): `connect` and
`disconnect` are `Event::Join` and `Event::Gone`; the three request actions are
`Session::request` from that socket; `driverReply`, `driverChanged` and `driverFrame`
are `Session::driver_event`; `restart` drops the session and calls `Session::new` on
the same directory. After every step the adapter drains the driver pipe and each
peer's channel, reads the operation log's latest receipt and the paused marker, and compares them with the
model state. Epochs and tickets are UUIDs in Rust and counters in the model; the
adapter numbers them in order of first appearance. An agent request with a stale
ticket resubmits the last ticket actually spent, so an actor that accepted a spent
ticket would fail replay. A saved trace must start with `Init` and hold at least one
action, and the pinned regression must end with ticket 1's receipt `Unknown`. Driver errors, refusals,
disconnects and restarts are the fault-injection points.

## Limits

- Random simulation and replay sample the state space; they do not prove the
  properties for every trace or for larger numbers of peers.
- `quint verify` (Apalache 0.62.4) does not complete: at `--max-steps 1` Apalache
  reports no error, but Quint cannot read its reply ("Cannot create a string longer
  than 0x1fffffe8 characters"); two steps fail the same way. The TLC backend does not terminate
  because the counters are unbounded. Bounded model checking needs a
  smaller encoding of the state (fewer nested records, bounded counters) and is
  left for a later version.
- Status replies, acks, frame delivery, the transition history and the ACP tag are
  not modelled. The property tests cover the history cap and backpressure; the fuzz
  target drops every peer's receiver, so it does not check frame delivery, acks or
  the ACP tag.
- Replies are compared by recipient and kind; request ids are not compared.
- The browser driver, the TypeScript client and the luau watchdog are outside the
  model.
