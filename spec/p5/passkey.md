# P5: an agent passkey's one signature

[passkey.qnt](passkey.qnt) is latch's model of the agent passkey (latch `spec/p5`),
copied unchanged from latch commit `0b1fab9cff8719e616242cca9f831497f9ebd487`. latch owns
it, with its safety checks, mutants and bounded proofs. This copy exists so that Relay's
CI can replay it against the code that signs.

[src/passkey/p5.rs](../../src/passkey/p5.rs) runs `quint` for 200 random traces of 20
steps and all but one of the model's 22 scenarios, and drives `Signer`
([src/passkey.rs](../../src/passkey.rs)) through each: the real `passkeys.json`, the
contract's check of each approval, and real P-256 signatures, which it verifies as a site
would. The scenario left out sets a state by hand to test a property of the model. After
every step it compares:

| Model | Signer |
|---|---|
| `loaded`, `armedAp` | Whether an approval is armed, which, and whether its one use is left |
| `stored` | The counter in the file |
| `asserts` | The signatures made: approval, challenge, counter and time |
| Where `arm` is enabled | Each approval tried on each open request, on a copy of the file |
| Where `assertion` is enabled | Each open request tried, on a copy; one that signs is tried again and must fail |

Two requests with the same challenge are made identical in everything an approval binds,
so only the approval's one use keeps them apart. Outside the signer, the driver plays the
session: it forgets a request a page cancels, and has no lease after a revoke. The
session's own part in that is in [src/passkey/tests.rs](../../src/passkey/tests.rs).

```sh
sh scripts/formal-tools.sh quint && eval "$(sh scripts/formal-tools.sh env)"
cargo test --locked --features p4 passkey::p4
```

`P5_TRACES` sets the number of random traces and `P4_SEED` the seed.

**Rule:** a pull request that changes what is modelled changes latch's model first, then
this copy and the commit above.
