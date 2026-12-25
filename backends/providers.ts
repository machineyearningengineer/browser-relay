// Cloud browsers that Relay creates through a provider's API (PLAN R6), and so
// has to stop: some are billed until they are, connected or not.
//
// Every session is created with this Identity's own tag, and its ID is saved
// before anything uses it. A start therefore stops what an earlier one left
// behind, even one that died between the provider creating a session and Relay
// hearing its ID. What cannot be stopped now is stopped at the next start.
//
// The providers' own CAPTCHA solving, recording and replay stay off. The API
// key and the connection URL are secrets: errors carry a provider's name, a
// step and an HTTP status, and nothing the provider wrote.
//
// Checked against mock APIs only, written from the providers' public docs.
import type { Source } from './attach.js'

export const PROVIDERS = ['kernel', 'browserbase', 'browser-use'] as const
export type ProviderName = (typeof PROVIDERS)[number]

// What one provider's API does, in Relay's terms.
interface Api {
  create(tag: string): Promise<{ id: string; url?: string }>
  // The connection URL of a session that still runs, else undefined.
  find(id: string): Promise<string | undefined>
  // The running sessions that carry the tag.
  list(tag: string): Promise<string[]>
  // Ends a session. One that already ended is not an error.
  stop(id: string): Promise<void>
  // Removes what the provider keeps of an ended session, where it can.
  erase?(id: string): Promise<void>
}

export interface Ledger {
  // Random and fixed for the Identity: it names no person, host or Identity.
  tag: string
  // Sessions created and not yet known to be stopped.
  read(): string[]
  write(ids: string[]): void
}

export class ProviderError extends Error {
  status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const LIMIT = 1024 * 1024

function client(
  label: string,
  base: string,
  headers: Record<string, string>,
  timeout: number,
) {
  return async (
    step: string,
    method: string,
    path: string,
    body?: object,
  ): Promise<{ data: any; headers: Headers }> => {
    let response: Response, text: string
    try {
      response = await fetch(base + path, {
        method,
        headers: {
          ...headers,
          ...(body && { 'content-type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
        // A redirect could carry the key to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      })
      text = await response.text()
    } catch {
      throw new ProviderError(`${label} did not answer (${step})`)
    }
    if (!response.ok)
      throw new ProviderError(
        `${label} refused (${step}): HTTP ${response.status}`,
        response.status,
      )
    if (text.length > LIMIT)
      throw new ProviderError(`${label} sent too much (${step})`)
    try {
      return { data: text ? JSON.parse(text) : undefined, headers: response.headers }
    } catch {
      throw new ProviderError(`${label} sent an unreadable answer (${step})`)
    }
  }
}
type Call = ReturnType<typeof client>

const ID = /^[A-Za-z0-9_-]{1,128}$/
// An ID goes into a path, and a listing decides what is stopped.
function id(label: string, value: unknown) {
  if (typeof value !== 'string' || !ID.test(value))
    throw new ProviderError(`${label} sent an invalid session`)
  return value
}
const array = (label: string, value: unknown): any[] => {
  if (!Array.isArray(value))
    throw new ProviderError(`${label} sent an unreadable answer (list)`)
  return value
}
const missing = (error: unknown) =>
  error instanceof ProviderError && [404, 410].includes(error.status!)
async function unless404<T>(work: Promise<T>) {
  try {
    return await work
  } catch (error) {
    if (!missing(error)) throw error
  }
}

const TAG = 'browser_relay'

function kernel(call: Call): Api {
  return {
    async create(tag) {
      const { data } = await call('create', 'POST', '/browsers', {
        // Deleted by Kernel after this long with no connection.
        timeout_seconds: 600,
        challenge_handling: { enabled: false },
        start_replay: false,
        tags: { [TAG]: tag },
      })
      return { id: id('Kernel', data?.session_id), url: data.cdp_ws_url }
    },
    async find(id) {
      const found = await unless404(call('find', 'GET', '/browsers/' + id))
      return found?.data?.cdp_ws_url
    },
    async list(tag) {
      const all: string[] = []
      let page = ''
      do {
        const { data, headers } = await call(
          'list',
          'GET',
          `/browsers?status=active&limit=100&tags[${TAG}]=${tag}` +
            (page && '&page_token=' + encodeURIComponent(page)),
        )
        for (const b of array('Kernel', data))
          // Checked here too: a filter the API ignored would list them all.
          if (b?.tags?.[TAG] === tag) all.push(id('Kernel', b.session_id))
        const next = headers.get('x-next-page-token') ?? ''
        page = next === page ? '' : next
      } while (page)
      return all
    },
    async stop(id) {
      await unless404(call('stop', 'DELETE', '/browsers/' + id))
    },
  }
}

function browserbase(call: Call): Api {
  const running = (s: any) => ['PENDING', 'RUNNING'].includes(s?.status)
  return {
    async create(tag) {
      const { data } = await call('create', 'POST', '/v1/sessions', {
        // Needed to connect again after a drop. It then runs until released.
        keepAlive: true,
        timeout: 21600,
        userMetadata: { [TAG]: tag },
        browserSettings: {
          solveCaptchas: false,
          recordSession: false,
          logSession: false,
        },
      })
      return { id: id('Browserbase', data?.id), url: data.connectUrl }
    },
    async find(id) {
      const found = await unless404(call('find', 'GET', '/v1/sessions/' + id))
      return running(found?.data) ? found!.data.connectUrl : undefined
    },
    async list(tag) {
      const query = encodeURIComponent(`user_metadata['${TAG}']:'${tag}'`)
      const all: string[] = []
      for (const status of ['PENDING', 'RUNNING']) {
        const { data } = await call(
          'list',
          'GET',
          `/v1/sessions?status=${status}&q=${query}`,
        )
        for (const s of array('Browserbase', data))
          if (running(s) && s.userMetadata?.[TAG] === tag)
            all.push(id('Browserbase', s.id))
      }
      return all
    },
    async stop(id) {
      const path = '/v1/sessions/' + id
      try {
        await call('stop', 'POST', path, { status: 'REQUEST_RELEASE' })
      } catch (error) {
        // The docs do not say how releasing an ended session is answered.
        const found = await unless404(call('stop', 'GET', path))
        if (running(found?.data)) throw error
      }
    },
    async erase(id) {
      // Refused with 409 until the session has ended.
      for (let i = 0; ; i++)
        try {
          await unless404(
            call('erase', 'DELETE', `/v1/sessions/${id}/artifacts`),
          )
          return
        } catch (error) {
          if ((error as ProviderError).status !== 409 || i === 4) throw error
          await pause(500)
        }
    },
  }
}

function browserUse(call: Call): Api {
  const LABEL = 'Browser Use'
  return {
    async create(tag) {
      const { data } = await call('create', 'POST', '/browsers', {
        // Minutes, and the most they allow. There is no idle timeout.
        timeout: 240,
        // On by default, through a proxy of theirs.
        proxyCountryCode: null,
        solveCaptchas: false,
        enableRecording: false,
        metadata: { [TAG]: tag },
      })
      return { id: id(LABEL, data?.id), url: data.cdpUrl ?? undefined }
    },
    async find(id) {
      const found = await unless404(call('find', 'GET', '/browsers/' + id))
      return found?.data?.status === 'active'
        ? (found.data.cdpUrl ?? undefined)
        : undefined
    },
    async list(tag) {
      const all: string[] = []
      for (let page = 1; ; page++) {
        const { data } = await call(
          'list',
          'GET',
          `/browsers?filterBy=active&pageSize=100&pageNumber=${page}&metadata=${TAG}%3D${tag}`,
        )
        const items = array(LABEL, data?.items)
        for (const b of items)
          if (b?.status === 'active' && b.metadata?.[TAG] === tag)
            all.push(id(LABEL, b.id))
        if (items.length < 100) return all
      }
    },
    async stop(id) {
      const path = '/browsers/' + id
      try {
        await call('stop', 'PATCH', path, { action: 'stop' })
      } catch (error) {
        const found = await unless404(call('stop', 'GET', path))
        if (found?.data?.status === 'active') throw error
      }
    },
  }
}

const KINDS = {
  kernel: {
    label: 'Kernel',
    base: 'https://api.onkernel.com',
    headers: (key: string) => ({ authorization: 'Bearer ' + key }),
    api: kernel,
  },
  browserbase: {
    label: 'Browserbase',
    base: 'https://api.browserbase.com',
    headers: (key: string) => ({ 'x-bb-api-key': key }),
    api: browserbase,
  },
  'browser-use': {
    label: 'Browser Use',
    base: 'https://api.browser-use.com/api/v4',
    headers: (key: string) => ({ 'x-browser-use-api-key': key }),
    api: browserUse,
  },
}

// A browser-level WebSocket URL. Browser Use hands out an https one, and its
// docs say to connect with wss in its place.
function socket(label: string, value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (url?.protocol === 'https:') url.protocol = 'wss:'
  // In the clear, the URL and everything on it could be read on the way.
  if (url?.protocol !== 'wss:' && !(url?.protocol === 'ws:' && LOCAL.includes(url.hostname)))
    throw new ProviderError(`${label} sent no usable connection`)
  return url.href
}
const LOCAL = ['127.0.0.1', 'localhost', '[::1]']

type Options = {
  // For tests: a mock API.
  base?: string
  timeout?: number
  log?: (line: string) => void
  // Aborted if the session is stopped, after which none is made.
  halt?: AbortSignal
}
function open(
  name: ProviderName,
  key: string,
  ledger: Ledger,
  { base = KINDS[name].base, timeout = 30000, log = () => {} }: Options,
) {
  const { label, headers, api: make } = KINDS[name]
  if (!/^[\x21-\x7e]{1,2048}$/.test(key))
    throw new ProviderError(`The ${label} key is not valid`)
  if (!ID.test(ledger.tag)) throw Error('Invalid tag')
  const api = make(client(label, base, headers(key), timeout))
  // Stops one session, trying again, and forgets it only once it is stopped.
  async function stop(id: string) {
    for (let i = 0; ; i++)
      try {
        await api.stop(id)
        break
      } catch (error) {
        if (i === 2) throw error
        await pause(250 * 2 ** i)
      }
    ledger.write(ledger.read().filter((other) => other !== id))
    await api.erase?.(id).catch(() => {
      log(`backend: ${label} kept its records of an ended session\n`)
    })
  }
  async function sweep() {
    // All are tried, so one failure does not keep the rest running.
    const all = async (ids: Iterable<string>) =>
      Promise.allSettled([...ids].map(stop))
    const kept = new Set(ledger.read())
    const [known, found] = await Promise.all([
      all(kept),
      api.list(ledger.tag).then(
        (ids) => all(new Set(ids.filter((id) => !kept.has(id)))),
        (reason): PromiseSettledResult<void>[] => [{ status: 'rejected', reason }],
      ),
    ])
    const failed = [...known, ...found].find((d) => d.status === 'rejected')
    if (failed) throw failed.reason
  }
  return { label, api, stop, sweep }
}

/** Stops every session of this Identity's that may still run, or throws. */
export const stopAll = async (name: ProviderName, key: string, ledger: Ledger, options: Options = {}) =>
  open(name, key, ledger, options).sweep()

/**
 * A new session at a provider, as something to attach to. Whatever an earlier
 * run left is stopped first. `release` stops the session, and says so if it
 * could not; its ID then stays in the ledger for the next start.
 */
export async function provide(
  name: ProviderName,
  key: string,
  ledger: Ledger,
  {
    // How long a session may take to be listed after a lost answer.
    settle = 3000,
    ...options
  }: Options & { settle?: number } = {},
): Promise<Source> {
  const { label, api, stop, sweep } = open(name, key, ledger, options)
  const log = options.log ?? (() => {})
  const add = (id: string) => ledger.write([...new Set([...ledger.read(), id])])

  // Refuses to start another while one may still be running and billed.
  await sweep()
  options.halt?.throwIfAborted()
  let made: { id: string; url?: string }
  try {
    made = await api.create(ledger.tag)
  } catch (error) {
    // It may have been made all the same, with only the answer lost, and be
    // listed only a little later.
    const status = (error as ProviderError).status
    if (!status || status >= 500) {
      await sweep().catch(() => {})
      await pause(settle)
    }
    await sweep().catch(() =>
      log(`backend: a ${label} session may still be running\n`),
    )
    throw error
  }
  try {
    add(made.id)
  } catch (error) {
    // One that cannot be written down must not outlive this start.
    await stop(made.id).catch(() => {})
    throw error
  }
  let first: string | undefined = made.url
  let released: Promise<void> | undefined
  return {
    async url() {
      if (released) throw new ProviderError(`The ${label} session was stopped`)
      // The first answer may come before the browser is up.
      for (let i = 0; ; i++) {
        const url = first ?? (await api.find(made.id))
        // Asked again for each reconnect: the URL can hold a token that ends.
        first = undefined
        if (url) return socket(label, url)
        if (i === 9)
          throw new ProviderError(`The ${label} session is no longer running`)
        await pause(500)
      }
    },
    release: () => (released ??= stop(made.id)),
  }
}
