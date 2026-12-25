# Shared acceptance suite

Scenarios every seam provider must pass, run over the provider channel
(latch `docs/SEAM.md`, Wire: "Shared acceptance suite, in stages"). The
suite plays the relay host: it pins the provider's key, runs the handshake,
sends descriptors, dispatch intents, receipts and revocation sync requests,
and decodes everything the provider sends through the seam's four stages
with the vendored validators in `../seam`.

| File | What it is |
|---|---|
| `world.ts` | `ProviderUnderTest`, what a provider offers the suite, and `World`, the provider state a scenario starts from |
| `suite.ts` | The scenarios: handshake, the C3 policy matrix from `seam/v1/suite/policy-matrix.json` (with the standing grant an approval leaves), decisions a page starts, attribution by lease, spend holds, receipts, revocation push, heartbeats and sync |
| `host.ts` | The relay host's side of the provider channel |
| `reference.ts` | The TypeScript reference provider, test only |
| `wire.ts` | JSON-lines framing, Ed25519 keys and envelope signing |
| `reference.test.ts` | The suite against the reference provider, with and without `seam.money` |
| `builtin.ts` | Relay's built-in provider (`src/provider.rs`), run in the test-only process `examples/provider.rs` |
| `client.test.ts` | Relay's own core taking its leases and revokes from the reference provider over a Unix socket, and from latch when it is given one, with a stand-in for the browser driver |
| `builtin.test.ts` | The suite against the built-in provider, which has no `seam.money` |
| `latch.ts` | latch, run in its own test-only process (`crates/latch/examples/provider.rs` there) |
| `latch.test.ts` | The suite against latch |
| `latch.check.ts` | Runs `latch.test.ts` and fails unless latch skips exactly the cases in `latch.skips.json`, for the reasons there |

Run it with Node 24, which runs the TypeScript directly:

```sh
node --test suite/reference.test.ts
cargo build --example provider && node --test suite/builtin.test.ts
cargo build && node --test suite/client.test.ts
# In a latch checkout: cargo build -p latch-cli --bin latch --example provider
LATCH_PROVIDER=<latch>/target/debug/examples/provider node suite/latch.check.ts
npm run build && LATCH_BIN=<latch>/target/debug/latch node --test suite/client.test.ts
npx tsc -p suite/tsconfig.json
```

**Adding a provider.** Implement `ProviderUnderTest` and call
`sharedSuite(() => new YourProvider())` from a `*.test.ts` here.
`start(world, hostKey)` maps `World` onto the provider's own records and
pins the host key, as pairing would. `World` names each lease's agent,
parent lease or grant and paired device (by key ID), so revoke scenarios can
check that a revoke of a lease, grant, agent, Identity or device covers exactly
what it should. An Identity's revoke ends every lease that covers it, on all
its Identities. If the provider's records cannot hold a world, `start` returns
why and the case is skipped with that reason. Cases that need a capability the provider does not offer are
skipped: spend scenarios need `seam.money`, and each matrix case names what
it needs in `requires` (adapter evidence travels only under `seam.money`).

**latch.** CI builds it from the commit `seam.lock` pins and runs the suite on
every PR. With `LATCH_PROVIDER` set, `client.test.ts` also connects Relay's
core to it. With `LATCH_BIN` set to a build of latch, it also runs latch itself
in a home of its own: a grant, a lease, decisions and receipts, end to end (this
needs `npm run build`). Every night `.github/workflows/compat.yml` runs all of it against latch
`main` and its last release, and latch runs its `main` against Relay's `main`
and last release. There latch may cover more than `latch.skips.json` says, never
less. A release from before the suite reached latch has nothing to run. A failed
night opens an issue for lane S; a run started by hand does not.

**C3 defaults.** Where the C3 table is silent, the matrix uses the stricter
reading Owen decided on 2026-12-22, recorded in latch `docs/SEAM.md` C3.
The reference provider follows it. Any later change lands in latch's matrix
first, and the pin bump brings it here.

**Decisions a page starts** use `page` descriptors, sent like any other: every
matrix case a page can start, plus what decides them (the destination, not the
initiator) and the gates a revoke drops. A page descriptor carries no adapter
evidence, `password_field` or `login`, so the cases that need one are left out.

**Not covered yet:** a `page` descriptor with no lease (a person is driving),
receipt queries from the provider, approval expiry, heartbeat timing and the
action lifecycle's restart rules. The P6 model in latch `spec/p6` covers those until lanes G and D1 add trace replay.

**Packaging.** `scripts/package.d/30-seam.sh` ships the generated
validators, the decoding stages and `check-fixtures.mjs` in the package. The
`packaged-validators` job in `.github/workflows/seam-suite.yml` runs them
against the fixtures with no checkout of either repository.
