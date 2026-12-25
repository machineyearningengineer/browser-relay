// Reads, writes and deletes the storage items a site recipe names (SEAM C2),
// for one origin at a time. Each function runs inside a document of that
// origin, in a world the page's own script cannot see: on the host through CDP
// (logins.ts), on a person's device through the extension (extension/). So each
// must stand alone: it is sent as text and can use nothing from this module.
import type {
  IndexedDbKey,
  JarIndexedDbItem,
  JarLocalStorageItem,
  JarOpfsFile,
  LocalStorageKey,
  OpfsFile,
} from './seam/v1/ts/types.js'

// What one origin holds of a recipe's items.
export interface Named {
  local_storage: LocalStorageKey[]
  indexed_db: IndexedDbKey[]
  opfs: OpfsFile[]
}
export interface Held {
  local_storage: JarLocalStorageItem[]
  indexed_db: JarIndexedDbItem[]
  opfs: JarOpfsFile[]
}
// A code, never a value or an error's text: both may quote the login.
export type Code = 'unsupported' | 'no_store' | 'bad_key' | 'failed'

// Every item named that is there. `unsupported` if one cannot be carried
// exactly, such as a record that is not plain JSON.
export async function readStorage(named: Named): Promise<Held | { code: Code }> {
  const wait = <T>(r: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
  // Whether SEAM's JSON gives back exactly this value: whole numbers, text with
  // no half of a character, at most 32 deep.
  const plain = (v: unknown, depth = 1): boolean => {
    if (v === null || typeof v === 'boolean') return true
    if (typeof v === 'string') return v.isWellFormed()
    if (typeof v === 'number') return Number.isSafeInteger(v) && !Object.is(v, -0)
    if (depth > 31 || typeof v !== 'object') return false
    if (Array.isArray(v))
      return Object.keys(v).length === v.length && v.every((x) => plain(x, depth + 1))
    return (
      Object.getPrototypeOf(v) === Object.prototype &&
      Object.entries(v).every(([k, x]) => k.isWellFormed() && plain(x, depth + 1))
    )
  }
  try {
    const held: Held = { local_storage: [], indexed_db: [], opfs: [] }
    for (const item of named.local_storage) {
      const value = localStorage.getItem(item.key)
      if (value === null) continue
      if (!plain(value)) return { code: 'unsupported' }
      held.local_storage.push({ ...item, value })
    }
    const databases = named.indexed_db.length
      ? new Set((await indexedDB.databases()).map((d) => d.name))
      : new Set()
    for (const item of named.indexed_db) {
      // Opening one that is not there would create it.
      if (!databases.has(item.database)) continue
      const db = await wait(indexedDB.open(item.database))
      try {
        if (!db.objectStoreNames.contains(item.store)) continue
        const store = db.transaction(item.store).objectStore(item.store)
        const value = await wait(store.get(JSON.parse(item.key)))
        if (value === undefined) continue
        if (!plain(value)) return { code: 'unsupported' }
        held.indexed_db.push({ ...item, value: JSON.stringify(value) })
      } finally {
        db.close()
      }
    }
    for (const item of named.opfs) {
      const parts = item.path.replace(/^\//, '').split('/')
      const name = parts.pop()!
      let dir = await navigator.storage.getDirectory()
      let file: File
      try {
        for (const part of parts) dir = await dir.getDirectoryHandle(part)
        file = await (await dir.getFileHandle(name)).getFile()
      } catch (e) {
        if ((e as Error).name === 'NotFoundError') continue
        throw e
      }
      if (file.size > 131072) return { code: 'unsupported' }
      let bytes = ''
      for (const b of new Uint8Array(await file.arrayBuffer())) bytes += String.fromCharCode(b)
      const content = btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      held.opfs.push({ ...item, content })
    }
    return held
  } catch {
    return { code: 'failed' }
  }
}

// Makes every item named exactly what `held` says, deleting those it leaves
// out. `no_store` if the site has not made the database or store a record goes
// in: only the site knows its version and shape.
export async function writeStorage(named: Named, held: Held): Promise<{ code?: Code }> {
  const wait = <T>(r: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
  const same = (a: unknown, b: unknown) => indexedDB.cmp(a, b) === 0
  const at = (value: any, path: string) =>
    path === '' ? value : path.split('.').reduce((v, part) => v?.[part], value)
  try {
    const databases = named.indexed_db.length
      ? new Set((await indexedDB.databases()).map((d) => d.name))
      : new Set()
    for (const item of named.indexed_db) {
      const record = held.indexed_db.find(
        (r) => r.database === item.database && r.store === item.store && r.key === item.key,
      )
      if (!databases.has(item.database)) {
        if (record) return { code: 'no_store' }
        continue
      }
      const db = await wait(indexedDB.open(item.database))
      try {
        if (!db.objectStoreNames.contains(item.store)) {
          if (record) return { code: 'no_store' }
          continue
        }
        const change = db.transaction(item.store, 'readwrite', { durability: 'strict' })
        const store = change.objectStore(item.store)
        const key = JSON.parse(item.key)
        const done = new Promise<void>((resolve, reject) => {
          change.oncomplete = () => resolve()
          change.onabort = change.onerror = () => reject(change.error)
        })
        done.catch(() => {})
        if (!record) store.delete(key)
        else {
          const value = JSON.parse(record.value)
          if (store.keyPath === null) store.put(value, key)
          else {
            // The value carries its own key, which must be the one named. The
            // store never makes one up.
            const own = Array.isArray(store.keyPath)
              ? store.keyPath.map((p) => at(value, p))
              : at(value, store.keyPath)
            let matches = false
            try {
              matches = same(own, key)
            } catch {}
            if (!matches) {
              change.abort()
              return { code: 'bad_key' }
            }
            store.put(value)
          }
        }
        await done
      } finally {
        db.close()
      }
    }
    for (const item of named.opfs) {
      const wanted = held.opfs.find((f) => f.path === item.path)
      const parts = item.path.replace(/^\//, '').split('/')
      const name = parts.pop()!
      let dir = await navigator.storage.getDirectory()
      if (!wanted) {
        try {
          for (const part of parts) dir = await dir.getDirectoryHandle(part)
          await dir.removeEntry(name)
        } catch (e) {
          if ((e as Error).name !== 'NotFoundError') throw e
        }
        continue
      }
      for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true })
      const file = await dir.getFileHandle(name, { create: true })
      const text = atob(wanted.content.replace(/-/g, '+').replace(/_/g, '/'))
      const out = await file.createWritable()
      await out.write(Uint8Array.from(text, (c) => c.charCodeAt(0)))
      await out.close()
    }
    // Last, as it cannot fail half way for want of a store.
    for (const item of named.local_storage) {
      const wanted = held.local_storage.find((i) => i.key === item.key)
      if (wanted) localStorage.setItem(item.key, wanted.value)
      else localStorage.removeItem(item.key)
    }
    return {}
  } catch {
    return { code: 'failed' }
  }
}

// The recipe's logged-in check (SEAM C2): what the site answers this browser at
// the recipe's URL. `unknown` if it did not answer, or could not: that says
// nothing about the login.
export async function checkLogin(check: {
  url: string
  status: number[]
  signed_out_path?: string
}): Promise<'in' | 'out' | 'unknown'> {
  try {
    const r = await fetch(check.url, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: AbortSignal.timeout(6000),
    })
    void r.body?.cancel().catch(() => {})
    if (check.signed_out_path !== undefined && new URL(r.url).pathname === check.signed_out_path)
      return 'out'
    if (check.status.includes(r.status)) return 'in'
    return r.status >= 500 || r.status === 429 ? 'unknown' : 'out'
  } catch {
    return 'unknown'
  }
}
