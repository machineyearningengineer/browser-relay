# P5: login sync, replayed

`p5.qnt` is latch's model of login sync (latch `spec/p5/p5.qnt` at commit `7b7392a`, unchanged; its README there explains every rule and mutant). It is copied so this repository can replay it against the code that implements it. Change it in latch first, then copy it.

| Half | Code | Replay |
|---|---|---|
| The host: decide a frame, import, roll back, log out, delete, remove a device | `src/logins.rs` | `src/p4/p5.rs`, run with the P4 replay: `cargo test --features p4 p4::`. Quint writes every scenario of the model and 300 random traces of 40 steps, and each is replayed. `P5_SEED` and `P5_TRACES` change the random ones |
| The extension: what to export, queue, send, drop and learn | `extension/device.ts` | `replay.test.ts`, from `traces.json`, as Quint does not run in that job |

After every step both sides must hold the same: the host's switch, site epoch and selection, stored login, browser login and the copies kept for a rollback, by the device, key and logout count they came from; members, removed keys, sequence numbers and logout counts; the extension's selection, queue, sequence number and what it knows of the host. The host's answer to each frame must be the model's. The host's replay also makes the browser do what the state owes, and checks that every sealed file it needs is still there.

The trace itself plays the site, the clock, the wire and latch's side, so these are not checked here: latch's log and heartbeats (`src/latch.rs` and the seam suite), and the order of awaits around an import (`src/sync/tests.rs`, and `sync.test.ts` with real browsers).

Six things differ on purpose:

- A session the site has ended counts as signed out in the browser on both sides. The host only learns of it when it asks.
- `liveSignIn` first tells the host the old login is gone, as a person's takeover does. A person who signs in by hand in the browser's own window is not modelled ([SECURITY](../../SECURITY.md)).
- An extension sends a sign-out again until the host answers it. In the model that is the wire's `replay`.
- A sign-out deletes what an earlier key of the device sent whatever its count, as an extension installed anew counts from 0. In the model a device's count never falls, so the two agree there.
- The model's browser keeps a change the moment it is made. Chrome writes it to disk later, so a real one that is killed can come back with an older login. The host marks the site until the change is written and clears it at the next start (`Logins::reopen`). The same goes for the one process of it that dies alone (`written.ts`). `src/sync/tests.rs` and `sync-kill.test.ts` test that; the replay restarts only a browser that had the time.
- The model's host tells a device that waits for its provider about the site. This one does not, and the extension keeps what it knew until it is let in. The replay tells it, as the model does; `src/sync/tests.rs`, `login-extension.test.ts` and `sync.test.ts` test the difference.

To write `traces.json` again after a change to the model:

```sh
eval "$(sh scripts/formal-tools.sh env)" && mkdir -p target/p5
quint test --max-samples=1 spec/p5/p5.qnt "--out-itf=target/p5/{test}_{seq}.itf.json"
quint run --max-steps=40 --max-samples=60 --n-traces=60 --seed=0x5eed spec/p5/p5.qnt "--out-itf=target/p5/r{seq}.itf.json"
node spec/p5/slim.mjs spec/p5/traces.json target/p5/*.itf.json
```
