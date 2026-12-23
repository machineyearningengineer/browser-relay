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
| `suite.ts` | The scenarios: handshake, the C3 policy matrix from `seam/v1/suite/policy-matrix.json` (with the standing grant an approval leaves), attribution by lease, spend holds, receipts, revocation push, heartbeats and sync |
| `host.ts` | The relay host's side of the provider channel |
| `reference.ts` | The TypeScript reference provider, test only |
| `wire.ts` | JSON-lines framing, Ed25519 keys and envelope signing |
| `reference.test.ts` | The suite against the reference provider, with and without `seam.money` |
| `builtin.ts` | Relay's built-in provider (`src/provider.rs`), run in the test-only process `examples/provider.rs` |
| `builtin.test.ts` | The suite against the built-in provider, which has no `seam.money` |

Run it with Node 24, which runs the TypeScript directly:

```sh
node --test suite/reference.test.ts
cargo build --example provider && node --test suite/builtin.test.ts
npx tsc -p suite/tsconfig.json
```

**Adding a provider.** Implement `ProviderUnderTest` and call
`sharedSuite(() => new YourProvider())` from a `*.test.ts` here. Lane D2
adds latch, run from the pinned commit.
`start(world, hostKey)` maps `World` onto the provider's own records and
pins the host key, as pairing would. `World` names each lease's agent,
parent lease and paired device (by key ID), so revoke scenarios can check
that a revoke of a lease, agent, Identity or device covers exactly what it
should. Cases that need a capability the provider does not offer are
skipped: spend scenarios need `seam.money`, and each matrix case names what
it needs in `requires` (adapter evidence travels only under `seam.money`).

**C3 defaults.** Where the C3 table is silent, the matrix uses the stricter
reading Owen decided on 2026-12-22, recorded in latch `docs/SEAM.md` C3.
The reference provider follows it. Any later change lands in latch's matrix
first, and the pin bump brings it here.

**Not covered yet:** decisions a page starts (the descriptor arrives from
the extension, not from a `describe`), receipt queries from the provider,
approval expiry, heartbeat timing and the action lifecycle's restart rules.
Lane G adds page-initiated decisions with the built-in provider. The P6 model in
latch `spec/p6` covers those until lanes G and D1 add trace replay.

**Packaging.** `scripts/package.d/30-seam.sh` ships the generated
validators, the decoding stages and `check-fixtures.mjs` in the package. The
`packaged-validators` job in `.github/workflows/seam-suite.yml` runs them
against the fixtures with no checkout of either repository.
