// Whether what the browser was told about a login is still so. Chrome keeps
// cookies and local storage in processes of their own, which write to disk up
// to a minute late. One that dies before that is started again with what is on
// disk, the login from before, while the browser goes on as if nothing
// happened. So for that time this watches both, and ends the browser and this
// process if one is lost: the core has marked the site (src/sync.rs) and clears
// it at the next start.
import type { launch } from './pipe.js'

const KEEPERS = ['network.mojom.NetworkService', 'storage.mojom.StorageService']
// A little longer than the core keeps its mark (WRITES in src/sync.rs).
// Counted in looks, as neither they nor Chrome's writes go on in a computer that
// sleeps, and its clock may jump.
const EVERY = 250
const LOOKS = 65000 / EVERY

export function writes({ root }: Pick<Awaited<ReturnType<typeof launch>>, 'root'>) {
  // The processes as they were before the change.
  const known = new Map<number, string>()
  let main: number | undefined,
    left = 0,
    timer: NodeJS.Timeout | undefined
  const watching = () => timer !== undefined
  function stop() {
    clearInterval(timer)
    timer = undefined
    known.clear()
  }
  async function look() {
    const { processInfo } = await root('SystemInfo.getProcessInfo')
    if (!watching()) return
    main = processInfo.find((p) => p.type === 'browser')?.id
    const now = new Set(processInfo.map((p) => p.id))
    if ([...known.keys()].some((id) => !now.has(id))) throw Error('gone')
    // One seen for the first time has started late, or in place of one that
    // is known, which is gone then.
    for (const p of processInfo) if (KEEPERS.includes(p.type)) known.set(p.id, p.type)
    const names = [...known.values()]
    if (new Set(names).size !== names.length) throw Error('replaced')
  }
  /** Comes back only if nothing was lost since the change. */
  async function still() {
    if (!watching()) return
    try {
      await look()
    } catch {
      if (!watching()) return
      process.stderr.write(
        'Part of the browser died before a changed login was on disk. Stopping, so that the next start clears it\n',
      )
      // Not closed, as its pages may be signed in again already.
      if (main) process.kill(main, 'SIGKILL')
      process.exit(1)
    }
  }
  return {
    watching,
    still,
    stop,
    /** Makes a change, with both processes watched from before it. */
    async during<T>(change: () => Promise<T>): Promise<T> {
      left = Infinity
      timer ??= setInterval(() => {
        if (--left < 0) stop()
        else void still()
      }, EVERY).unref()
      await still()
      try {
        return await change()
      } finally {
        left = LOOKS
      }
    },
  }
}
