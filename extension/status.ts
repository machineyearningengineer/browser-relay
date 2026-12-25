// What the extension's page and its worker say to each other.
export interface SiteStatus {
  site: string
  // This build has rules for it.
  known: boolean
  // What Chrome must allow before it can be read.
  origins: string[]
  selected: boolean
  // The host syncs it.
  there: boolean
  waits: boolean
  note?: string
}
export interface Status {
  paired: boolean
  removed: boolean
  contacted: boolean
  member: boolean
  on: boolean
  locked: boolean
  address?: string
  problem: string
  sites: SiteStatus[]
}
export type Request =
  | { op: 'status' | 'sync' | 'unpair' }
  | { op: 'pair'; address: string; code: string }
  | { op: 'select' | 'remove' | 'export' | 'replace'; site: string }
