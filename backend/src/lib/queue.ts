import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getLibrary, libraryWithout, type Library } from '../services/library.js'
import type { CarryoverError, Removal } from './carryover.js'
import { quarantinePath } from './quarantine.js'
import type { Item } from '../types/beets.js'

/**
 * Deletes that wait for music-apply, kept in one JSON file so they survive a restart. This module only
 * holds the state; quarantine.ts changes it, one step at a time, and runs the jobs.
 */

/** A track as it was when the delete was asked for. beets reuses ids, so an id alone is never enough. */
export interface Ref { id: number; path: string; mb_trackid: string; title: string; length: number }

export interface Job {
  id: string
  at: string
  label: string
  /** waiting: runs by itself. question: needs an answer first. failed: see `error`. */
  state: 'waiting' | 'question' | 'failed'
  error?: string
  conflict?: Pick<CarryoverError, 'needsKeeper' | 'unmatched'>
  items: Ref[]
  mode: Removal['mode']
  /** albums: which of `items` each album holds. */
  albums?: number[][]
  /** claude-*: tracks of the copies that stay. */
  pool?: Ref[]
  groupHasOthers?: boolean
  keepers?: Record<string, number | null>
  /** The tracks chosen in `keepers`. */
  keeperRefs?: Ref[]
  allowUnmatched?: number[]
}

export const queueFile = () => path.join(quarantinePath(), 'queue.json')

export function readJobs(): Job[] {
  let text: string
  try {
    text = fs.readFileSync(queueFile(), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`the delete queue ${queueFile()} can't be read: ${String(err)}`)
  }
  try {
    const jobs = JSON.parse(text)
    if (Array.isArray(jobs)) return jobs
  } catch {
    // same answer as for anything else that isn't a list
  }
  throw new Error(`the delete queue ${queueFile()} is damaged. Fix it, or remove it to drop the waiting deletes`)
}

export function writeJobs(jobs: Job[]): void {
  const tmp = `${queueFile()}.tmp`
  fs.mkdirSync(path.dirname(tmp), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(jobs, null, 1))
  fs.renameSync(tmp, queueFile())
}

export const waitingIds = () => new Set(readJobs().filter(j => j.state === 'waiting').flatMap(j => j.items.map(r => r.id)))

let view: { full: Library; key: string; library: Library } | undefined

/** What the pages show: the library without tracks waiting to be deleted. Same object until either changes. */
export async function visibleLibrary(): Promise<Library> {
  const hidden = waitingIds()
  const key = [...hidden].join(',')
  const full = await getLibrary()
  if (view?.full !== full || view.key !== key) view = { full, key, library: await libraryWithout(hidden) }
  return view.library
}

const ref = (i: Item): Ref => ({ id: i.id, path: i.path, mb_trackid: i.mb_trackid ?? '', title: i.title, length: i.length ?? 0 })

const sameTrack = (r: Ref, i?: Item) => !!i && i.path === r.path && (i.mb_trackid ?? '') === r.mb_trackid
  && (!!r.mb_trackid || (i.title === r.title && Math.abs((i.length ?? 0) - r.length) < 0.5))

export const refsMatch = (refs: Ref[], byId: Map<number, Item>) => refs.every(r => sameTrack(r, byId.get(r.id)))

export function newJob(items: Item[], removal: Removal, library: Item[]): Job {
  const [first] = items
  const albums = new Set(items.map(i => i.album_id ?? `${i.albumartist}\0${i.album}`))
  const label = items.length === 1 ? `"${first.title}" by ${first.artist}`
    : `"${first.album || first.title}" by ${first.albumartist || first.artist}${albums.size > 1 ? ` and ${albums.size - 1} more` : ''}`
  const job: Job = {
    id: randomBytes(6).toString('hex'),
    at: new Date().toISOString(),
    label,
    state: 'waiting',
    items: items.map(ref),
    mode: removal.mode,
    albums: removal.albums?.map(a => a.map(i => i.id)),
    pool: removal.pool?.map(ref),
    groupHasOthers: removal.groupHasOthers,
  }
  return withAnswer(job, removal, library)
}

/** The job, waiting again, with these answers added to the ones it had. */
export function withAnswer(job: Job, answer: Pick<Removal, 'keepers' | 'allowUnmatched'>, library: Item[]): Job {
  const chosen = new Set(Object.values(answer.keepers ?? {}))
  const keepers = { ...job.keepers, ...answer.keepers }
  const kept = new Set(Object.values(keepers))
  const fresh = library.filter(i => chosen.has(i.id)).map(ref)
  return {
    ...job,
    state: 'waiting',
    error: undefined,
    conflict: undefined,
    keepers,
    keeperRefs: [...(job.keeperRefs ?? []).filter(r => kept.has(r.id) && !chosen.has(r.id)), ...fresh],
    allowUnmatched: [...new Set([...job.allowUnmatched ?? [], ...answer.allowUnmatched ?? []])],
  }
}

/** The job's request against the library as it is now. Throws when it can no longer be done safely. */
export function jobRemoval(job: Job, byId: Map<number, Item>): Removal {
  const pool = job.pool?.filter(r => sameTrack(r, byId.get(r.id))).map(r => byId.get(r.id)!)
  if (pool?.length === 0) throw new Error('the copy that was to stay is gone, so this would delete the last one')
  const good = new Set((job.keeperRefs ?? []).filter(r => sameTrack(r, byId.get(r.id))).map(r => r.id))
  return {
    mode: job.mode,
    albums: job.albums?.map(a => a.map(id => byId.get(id)!)),
    pool,
    groupHasOthers: job.groupHasOthers,
    // A chosen copy that has changed becomes -1, an answer that fits nothing, so the user is asked again
    keepers: Object.fromEntries(Object.entries(job.keepers ?? {}).map(([k, v]) => [k, v === null || good.has(v) ? v : -1])),
    allowUnmatched: job.allowUnmatched,
  }
}
