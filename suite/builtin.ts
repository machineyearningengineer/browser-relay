// Relay's built-in provider (src/provider.rs) for the shared suite. It runs
// in examples/provider.rs, a test-only process this drives over stdio; the
// frames themselves pass through unchanged.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { duplexPair, type Duplex } from 'node:stream'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { RevokeTarget } from '../seam/v1/ts/types.js'
import { b64, unb64 } from './wire.ts'
import type { ProviderUnderTest, World } from './world.ts'

export class BuiltinProvider implements ProviderUnderTest {
  readonly name: string = 'built-in'
  // Spend caps exist only with latch (SEAM C3), so it offers no seam.money.
  readonly capabilities = ['seam.core', 'seam.provider']
  protected readonly binary: string = fileURLToPath(new URL('../target/debug/examples/provider', import.meta.url))
  protected readonly build: string = 'cargo build --example provider'
  private publicKey: Buffer = Buffer.alloc(0)
  private process?: ChildProcessWithoutNullStreams
  private streams = new Map<number, Duplex>()
  private pending = new Map<number, { resolve: (uncovered?: string) => void; reject: (e: Error) => void }>()
  private count = 0
  private failed?: Error

  get key() {
    return this.publicKey
  }

  async start(world: World, hostKey: Buffer) {
    await this.launch()
    return this.trust(world, hostKey)
  }

  /** Runs the process, and returns the key it made. */
  async launch() {
    const child = spawn(this.binary, { stdio: ['pipe', 'pipe', 'pipe'] })
    this.process = child
    let stderr = ''
    child.stderr.on('data', (d) => (stderr += d))
    child.stdin.on('error', () => {})
    const key = new Promise<Buffer>((resolve, reject) => {
      const fail = (e: Error) => {
        this.failed = e
        reject(e)
        for (const p of this.pending.values()) p.reject(e)
        this.pending.clear()
        for (const s of this.streams.values()) s.destroy()
      }
      child.on('error', (e) => fail(new Error(`${this.binary}: ${e.message}. Run ${this.build}`)))
      child.on('close', (code) => fail(new Error(`the ${this.name} provider exited (${code}): ${stderr}`)))
      createInterface({ input: child.stdout }).on('line', (line) => {
        const m = JSON.parse(line)
        if (m.key) resolve(unb64(m.key))
        else if (m.frame) this.streams.get(m.channel)?.write(JSON.stringify(m.frame) + '\n')
        else if (m.close) this.streams.get(m.channel)?.end()
        else {
          this.pending.get(m.done)?.resolve(m.uncovered)
          this.pending.delete(m.done)
        }
      })
    })
    return (this.publicKey = await key)
  }

  trust(world: World, hostKey: Buffer) {
    return this.run({ type: 'start', world, host: b64(hostKey) })
  }

  /** Sends one command; resolves once every frame it caused was delivered. */
  protected run(command: Record<string, unknown>) {
    return new Promise<string | void>((resolve, reject) => {
      if (this.failed) return reject(this.failed)
      const n = ++this.count
      this.pending.set(n, { resolve, reject })
      this.process!.stdin.write(JSON.stringify({ ...command, n }) + '\n')
    })
  }

  async connect(): Promise<Duplex> {
    const [host, provider] = duplexPair()
    const channel = this.streams.size + 1
    this.streams.set(channel, provider)
    // A failure to run a command ends the process, which ends every stream.
    const forward = (command: Record<string, unknown>) => void this.run({ ...command, channel }).catch(() => {})
    createInterface({ input: provider }).on('line', (line) => forward({ type: 'line', line }))
    provider.on('close', () => forward({ type: 'closed' }))
    await this.run({ type: 'open', channel })
    return host
  }

  async answer(requestId: string, yes: boolean) {
    await this.run({ type: 'answer', request: requestId, yes })
  }

  async revoke(target: RevokeTarget) {
    await this.run({ type: 'revoke', target })
  }

  async heartbeat() {
    await this.run({ type: 'heartbeat' })
  }

  async stop() {
    const child = this.process
    // A process a signal ended has no exit code, and has closed already.
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const closed = new Promise((resolve) => child.on('close', resolve))
    let stuck = false
    const kill = setTimeout(() => {
      stuck = true
      child.kill('SIGKILL')
    }, 10_000)
    child.stdin.end()
    await closed
    clearTimeout(kill)
    if (stuck) throw new Error(`the ${this.name} provider did not exit when its input closed`)
  }
}
