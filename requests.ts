// What pages ask the network for by themselves, where the action policy is
// enforced (SEAM C3, "Requests a page makes by itself"). This decides which
// requests could be an agent's doing and holds each until the core
// (src/main.rs) answers; the core knows who drives and what is allowed.
import { classifyRequest } from './classify.js'
import {
  register,
  type Owner,
  type PausedRequest,
  type Sockets,
  type Verdict,
} from './fetch.js'

type Answer = {
  request: string
  ok: boolean
  why?: string
  // It is part of the agent's last action, and so are redirects of it.
  covered?: boolean
}

// How long an action the agent was allowed also covers what its tab then asks
// of the action's site.
export const COVERS = 10_000
// Requests of an action remembered for a redirect that may follow, newest kept.
// The redirect of a forgotten one is judged like any other request.
const CHAINS = 1000
// Questions at the core at once. More wait their turn.
const ASKING = 32

let on = false
// Whether an agent drove last, or nothing says who did.
let judging = true
let emit: (line: object) => void = () => {}
let started = false
// Tabs opened by nothing an agent touched. Every other target counts as
// touched: a tab that was there before, one that is gone, a shared worker.
const untouched = new Set<string>()
const opened = new Set<string>()
let cover: { page: string; site: string; until: number } | undefined
// Covered requests, with the site of the action each is part of.
const chains = new Map<string, string>()
let stopped: string | undefined
let next = 0
const asking = new Map<string, (answer: Answer) => void>()
const queue: (() => void)[] = []

const applies = (owner: Owner) =>
  on && judging && !owner.extension && !untouched.has(owner.page ?? '')

async function ask(r: PausedRequest): Promise<Verdict | undefined> {
  if (!applies(r)) return
  const to = URL.parse(r.url)
  // These never leave the browser.
  if (to && /^(data|blob|about|chrome-extension|chrome):$/.test(to.protocol))
    return
  if (!to || !/^https?:$/.test(to.protocol)) return { block: 'scheme' }
  const { class: said } = classifyRequest(r)
  const of = r.redirectOf && chains.get(r.redirectOf)
  while (asking.size >= ASKING) await new Promise<void>((go) => queue.push(go))
  const request = String(++next)
  const answer = await new Promise<Answer>((resolve) => {
    asking.set(request, resolve)
    emit({
      request,
      class: said,
      site: to.origin,
      from: r.from,
      method: r.method,
      navigation: r.navigation,
      tab: r.page,
      redirect_of: of || undefined,
    })
  })
  if (answer.ok) {
    if (answer.covered && r.id) {
      if (chains.size >= CHAINS) chains.delete(chains.keys().next().value!)
      chains.set(r.id, to.origin)
    }
    return
  }
  // An image or script left out is too common to tell the agent about.
  if (said !== 'read') stopped = answer.why ?? 'not allowed'
  return { block: 'policy' }
}

register({ name: 'policy', active: () => on, decide: ask })

export const requests = {
  begin(enforced: boolean, send: typeof emit) {
    on = enforced
    emit = send
  },
  // From here on the driver sees every tab open.
  watching() {
    started = true
  },
  on: () => on,
  // Whether what a page does now may be an agent's doing.
  judging: () => on && judging,
  set(guard: { on: boolean; judge: boolean; live: boolean }) {
    on = guard.on
    judging = guard.judge
    // Its lease over, nothing is part of an agent's action.
    if (!guard.live) {
      cover = undefined
      chains.clear()
    }
  },
  answer(answer: Answer) {
    asking.get(answer.request)?.(answer)
    asking.delete(answer.request)
    queue.shift()?.()
  },
  open(tab: { targetId: string; openerId?: string }) {
    if (opened.has(tab.targetId)) return
    opened.add(tab.targetId)
    if (started && (!tab.openerId || untouched.has(tab.openerId)))
      untouched.add(tab.targetId)
  },
  closed(page: string) {
    untouched.delete(page)
  },
  // The agent acts on this tab or reads it. True the first time.
  touch: (page: string) => untouched.delete(page),
  // An action was allowed: WebSockets to that site are part of it. The core
  // keeps the same for requests.
  cover(page: string, site?: string) {
    cover = site ? { page, site, until: Date.now() + COVERS } : undefined
  },
  // A page cannot be asked to wait for a socket, so which may connect is set
  // before one is tried. One can carry anything, as a POST can, and like a POST
  // it may go only where an allowed action covers it.
  sockets(owner: Owner): Sockets {
    if (!applies(owner)) return
    const covers =
      cover && cover.page === owner.page && Date.now() < cover.until
    return { except: covers ? [cover!.site] : [] }
  },
  // Why a page was last kept from doing something, told once.
  stopped() {
    const why = stopped
    stopped = undefined
    return why
  },
}
