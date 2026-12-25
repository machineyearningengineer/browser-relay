// latch for the shared suite: its real provider channel, policy and store, in
// latch's test-only process (crates/latch/examples/provider.rs), which takes
// the same commands as Relay's. LATCH_PROVIDER is the path of a build.
import { BuiltinProvider } from './builtin.ts'

export class LatchProvider extends BuiltinProvider {
  override readonly name = 'latch'
  protected override readonly binary = process.env.LATCH_PROVIDER ?? 'LATCH_PROVIDER is not set'
  protected override readonly build = 'cargo build -p latch-cli --example provider in latch, and set LATCH_PROVIDER to it'

  /** Serves the same records on a Unix socket, on latch's own timers. */
  async listen(path: string) {
    await this.run({ type: 'listen', path })
  }

  async hangup() {
    await this.run({ type: 'hangup' })
  }
}
