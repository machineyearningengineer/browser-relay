// What outlives the service worker: the state and the queue of encrypted logins
// in extension storage, and the device key in IndexedDB, where script can use
// it but not read it. Never a login in the clear.
import type { Identity } from './crypto.js'
import { type Device, fresh } from './device.js'
import type { Host } from './wire.js'

export interface Kept {
  device: Device
  host?: Host
  // The host may hold a login from here, so a sign-out here must reach it.
  live: Record<string, true>
  // Sign-outs the host has not answered yet, by the count each was made at.
  // One whose answer was lost is sent again: it only removes, and only what
  // was sent before it.
  owed: Record<string, number>
  // Deletes the host has not answered yet, by the epoch each was made under.
  deletes: Record<string, number>
  // Where the person said to replace the login the host has, until it does.
  replace: Record<string, true>
  // The sites the host said it syncs.
  there: string[]
  // The host's word on the last login of a site, for the page.
  notes: Record<string, string>
}

export async function load(): Promise<Kept> {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  const { kept } = await chrome.storage.local.get('kept')
  return (kept as Kept | undefined) ?? { device: fresh(), live: {}, owed: {}, deletes: {}, replace: {}, there: [], notes: {} }
}

let saving = Promise.resolve()
/** Saved in the order asked. Resolves once this one is on disk. */
export function save(kept: Kept) {
  const copy = structuredClone(kept)
  const saved = saving.then(() => chrome.storage.local.set({ kept: copy }))
  saving = saved.catch(() => {})
  return saved
}

const wait = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
async function keys<T>(mode: IDBTransactionMode, use: (s: IDBObjectStore) => IDBRequest<T>) {
  const opening = indexedDB.open('identity', 1)
  opening.onupgradeneeded = () => opening.result.createObjectStore('keys')
  const db = await wait(opening)
  try {
    const change = db.transaction('keys', mode, { durability: 'strict' })
    const done = new Promise<void>((resolve, reject) => {
      change.oncomplete = () => resolve()
      change.onabort = () => reject(change.error)
    })
    const got = await wait(use(change.objectStore('keys')))
    await done
    return got
  } finally {
    db.close()
  }
}
export const identity = (): Promise<Identity | undefined> =>
  keys('readonly', (s) => s.get('me'))
export const keepIdentity = (me: Identity) => keys('readwrite', (s) => s.put(me, 'me'))
export const dropIdentity = () => keys('readwrite', (s) => s.delete('me'))
