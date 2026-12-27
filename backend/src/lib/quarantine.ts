import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { beetsDelete } from '../services/beets.js'
import { existingIds, explicitFlags, getLibrary, invalidateLibrary, itemsSharingFiles } from '../services/library.js'
import { carryoverBody, CarryoverError, holdApplyLock, LockBusyError, navidromeDb, prepareCarry, unfinishedJournals, type Removal } from './carryover.js'
import { exists, fileKey, libraryPath, moveFile, musicPath, resolvePath } from './files.js'
import { logger } from './logger.js'
import { jobRemoval, newJob, readJobs, refsMatch, waitingIds, withAnswer, writeJobs, type Job } from './queue.js'
import type { Item } from '../types/beets.js'

/** One JSON line per removed track. Same fields as the music-apply `excluded.jsonl` ledger. */
export interface DeletedRow {
  how: string
  batch: string
  at: string
  reason?: string | null
  item_id?: number
  mb_trackid?: string
  isrc?: string
  mb_albumid?: string
  artist?: string
  albumartist?: string
  title?: string
  album?: string
  length?: number
  explicit?: string | null
  path?: string
  quarantined_to?: string | null
  /** beets id of the copy that took over its ratings and playlist spots. */
  carried_to?: number
}

export const quarantinePath = () => process.env.QUARANTINE_PATH || `${musicPath() ?? '/music'}/_quarantine`
export const deletionLog = () => process.env.DELETION_LOG || `${quarantinePath()}/deleted.jsonl`
/** How the quarantine folder is named outside this container; only used in the log. */
const quarantineLabel = () => process.env.QUARANTINE_HOST_PATH || quarantinePath()

/** The request no longer matches the library (already deleted, not found): reload and try again. */
export class StaleError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

/** Status and body for a delete that failed in a way the browser can act on. */
export function deleteFailure(err: unknown): { status: number; body: object } | undefined {
  const ask = carryoverBody(err)
  if (ask) return { status: 409, body: ask }
  if (err instanceof StaleError) return { status: err.status, body: { error: err.message } }
  return undefined
}

// Deletes run one at a time, and each works out what it removes only when its turn comes,
// so a second request for the same tracks sees them gone instead of carrying their plays over twice.
let queue: Promise<unknown> = Promise.resolve()

function inTurn<T>(step: () => Promise<T>): Promise<T> {
  const run = queue.then(step)
  queue = run.catch(() => {})
  return run
}

type Resolve = () => Promise<{ items: Item[]; removal: Removal }>

/** Delete now, or fail (LockBusyError while music-apply runs). */
export function quarantineItems(resolve: Resolve): Promise<{ removed: number; quarantined: number }> {
  return inTurn(() => underLock(async () => {
    const { items, removal } = await resolve()
    return removeNow(items, removal)
  }))
}

/**
 * music-apply changes the library and renders playlists under its lock. Hold it from before the tracks
 * are looked up until the delete has settled, so what was checked is what gets deleted.
 */
async function underLock<T>(work: () => Promise<T>, attempts?: number): Promise<T> {
  const release = navidromeDb() ? await holdApplyLock(attempts) : undefined
  try {
    invalidateLibrary()
    return await work()
  } finally {
    await release?.()
  }
}

/**
 * Delete now, or put the delete in the queue while music-apply runs or older deletes wait: order
 * matters, since ratings move to the copy that stays. Refusals and questions still come back at once.
 */
export function deleteOrQueue(resolve: Resolve): Promise<{ removed: number; quarantined: number; queued: number }> {
  return inTurn(async () => {
    const waiting = waitingIds()
    if (waiting.size === 0) {
      try {
        return await underLock(async () => {
          const { items, removal } = await resolve()
          return { ...await removeNow(items, removal), queued: 0 }
        })
      } catch (err) {
        if (!(err instanceof LockBusyError)) throw err
      }
    }
    const { items, removal } = await resolve()
    if (items.some(i => waiting.has(i.id))) throw new StaleError(409, 'Some of these tracks are already waiting to be deleted.')
    await check(items)
    const library = (await getLibrary()).items
    const carry = await prepareCarry(items, removal, library, waiting)
    carry?.close()
    const job = newJob(items, removal, library)
    writeJobs([...readJobs(), job])
    logger.info(`queued ${job.label} (${items.length} tracks) until music-apply is done`)
    return { removed: 0, quarantined: 0, queued: items.length }
  })
}

/** Run the waiting deletes, oldest first, until music-apply gets in the way. */
export async function drain(): Promise<void> {
  for (const { id } of readJobs().filter(j => j.state === 'waiting')) {
    if (!await inTurn(() => runJob(id))) return
  }
}

/** False when music-apply is running, so the rest has to wait too. */
async function runJob(id: string): Promise<boolean> {
  const job = readJobs().find(j => j.id === id && j.state === 'waiting')
  if (!job) return true // cancelled
  const update = (change?: Partial<Job>) => writeJobs(readJobs().flatMap(j => j.id !== id ? [j] : change ? [{ ...j, ...change }] : []))
  try {
    await underLock(async () => {
      const byId = new Map((await getLibrary()).items.map(i => [i.id, i]))
      // Already gone: beetjuice stopped right after this delete, or they were removed elsewhere
      if (!job.items.some(r => byId.has(r.id))) {
        const open = await unfinishedJournals(quarantinePath())
        if (open.length > 0) throw unfinished(open)
        return
      }
      if (!refsMatch(job.items, byId)) throw new StaleError(409, 'These tracks changed while waiting, so nothing was deleted.')
      await removeNow(job.items.map(r => byId.get(r.id)!), jobRemoval(job, byId))
    }, 1)
    update()
  } catch (err) {
    if (err instanceof LockBusyError) return false
    if (err instanceof CarryoverError) {
      update({ state: 'question', error: err.message, conflict: { needsKeeper: err.needsKeeper, unmatched: err.unmatched } })
    } else {
      logger.error(`queued delete of ${job.label} failed: ${String(err)}`)
      update({ state: 'failed', error: err instanceof StaleError ? err.message : String(err), conflict: undefined })
    }
  }
  return true
}

/** Cancel a waiting delete or dismiss a failed one. Waits its turn, so it never cuts into a running delete. */
export function cancelJob(id: string): Promise<void> {
  return inTurn(async () => {
    const jobs = readJobs()
    if (!jobs.some(j => j.id === id)) throw new StaleError(404, 'This delete is no longer in the queue. It may have just finished.')
    writeJobs(jobs.filter(j => j.id !== id))
  })
}

/** Try a stopped delete again, adding any new answers to the earlier ones. */
export function retryJob(id: string, answer: Pick<Removal, 'keepers' | 'allowUnmatched'>): Promise<void> {
  return inTurn(async () => {
    const jobs = readJobs()
    const job = jobs.find(j => j.id === id)
    if (!job) throw new StaleError(404, 'This delete is no longer in the queue.')
    const waiting = waitingIds()
    if (job.state !== 'waiting' && job.items.some(r => waiting.has(r.id))) {
      throw new StaleError(409, 'Some of these tracks are already waiting in another delete.')
    }
    const next = withAnswer(job, answer, (await getLibrary()).items)
    writeJobs(jobs.map(j => j.id === id ? next : j))
  })
}

/** Start the worker. Waiting deletes from before a restart are picked up too. */
export function startQueue(everyMs = 5000): void {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      await drain()
    } catch (err) {
      logger.error(`delete queue: ${String(err)}`)
    } finally {
      busy = false
    }
  }
  void tick()
  setInterval(tick, everyMs).unref()
}

interface Move { from: string; to: string }
interface Planned { item: Item; src: string; dest: string; moves: Move[] }

const unfinished = (open: string[]) =>
  new Error(`an earlier carry-over did not finish (${open.join(', ')}); check Navidrome against it, then set its "state" to "done"`)

/** Everything that can refuse a delete before anything is touched. Returns the real library folder. */
async function check(items: Item[]): Promise<string> {
  if (items.length === 0) throw new StaleError(404, 'Nothing to delete. Reload and try again.')
  const present = existingIds(items.map(i => i.id))
  if (present.size !== items.length) throw new StaleError(409, 'Some of these tracks were already deleted. Reload and try again.')
  // Two library entries can point at one file: it looks like a duplicate, but there is no second copy
  const [shared] = itemsSharingFiles(items)
  if (shared) {
    throw new StaleError(409, `Not deleted: "${shared.item.title}" and library entry ${shared.other.id} ("${shared.other.title}" on `
      + `"${shared.other.album}") are the same file, so this would remove your only copy. Nothing was changed.`)
  }
  const root = await fs.realpath(libraryPath())
  // An unmounted share would make every file look "already gone"
  if ((await fs.readdir(root)).length === 0) throw new Error(`library folder ${root} is empty; is it mounted?`)
  await checkLog()
  // Until someone has checked an unfinished carry-over, nothing is deleted
  const open = await unfinishedJournals(quarantinePath())
  if (open.length > 0) throw unfinished(open)
  for (const item of items) await sourceOf(item, root)
  return root
}

/** The track's file, which must be inside the library folder (also through symlinks). */
async function sourceOf(item: Item, root: string): Promise<string> {
  const src = path.resolve(resolvePath(item.path))
  const real = await fs.realpath(src).catch(ignoreMissing)
  if (!inside(path.resolve(libraryPath()), src) || (real && !inside(root, real))) {
    throw new Error(`refused: ${src} is not in the library folder`)
  }
  return src
}

/** Runs under music-apply's lock. */
async function removeNow(items: Item[], removal: Removal) {
  const root = await check(items)
  const at = new Date()
  const batch = `${at.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${randomBytes(4).toString('hex')}-beetjuice`

  // Check every path before touching any file
  const plan: Planned[] = []
  for (const item of items) {
    const src = await sourceOf(item, root)
    plan.push({ item, src, dest: path.join(quarantinePath(), batch, path.relative(path.resolve(libraryPath()), src)), moves: [] })
  }

  // Ratings and playlist spots go to the copy that stays first; if that fails, nothing moves
  const carry = await prepareCarry(items, removal, (await getLibrary()).items)
  try {
    return await moveAndRemove(items, plan, batch, at, carry)
  } finally {
    carry?.close()
  }
}

async function moveAndRemove(items: Item[], plan: Planned[], batch: string, at: Date, carry: Awaited<ReturnType<typeof prepareCarry>>) {
  const explicit = explicitFlags(items.map(i => i.id))
  const journal = path.join(quarantinePath(), batch, 'carryover.json')
  // Decided again under Navidrome's write lock, even when pre-flight found nothing to carry
  if (carry) await carry.apply(journal)

  let failure: unknown
  try {
    for (const p of plan) {
      p.dest = await freePath(p.dest)
      await move(p, p.src, p.dest)
      await move(p, withExt(p.src, '.lrc'), withExt(p.dest, '.lrc')) // synced lyrics travel with the track
    }
    // Database entry only (never ?delete): the files are already in quarantine
    await beetsDelete(`/item/${items.map(i => i.id).join(',')}`)
  } catch (err) {
    failure = err
  }
  invalidateLibrary()

  // The database decides: whatever is still in it gets its files back
  const kept = existingIds(items.map(i => i.id))
  const removed = plan.filter(p => !kept.has(p.item.id))
  // By path, not by entry: when two entries in this batch share a file, only the first one moved it
  const keptFiles = new Set(plan.filter(p => kept.has(p.item.id)).map(p => fileKey(p.item.path)))
  for (const p of plan) {
    if (keptFiles.has(fileKey(p.item.path))) for (const m of p.moves.splice(0).reverse()) await moveFile(m.to, m.from)
  }
  // Tracks that stay keep what they had: take back what was carried over for them only
  let carryNote = ''
  if (carry) {
    try {
      await carry.settle(new Set(removed.map(p => p.item.id)))
    } catch (err) {
      carryNote = `; ratings/playlists carry-over for the tracks that stayed could not be taken back, see ${journal}: ${String(err)}`
      if (kept.size === 0) logger.error(carryNote)
    }
  }
  const carriedTo = new Map(carry?.pairs.filter(p => !kept.has(p.item.id)).map(p => [p.item.id, p.keeper.id]))

  if (removed.length > 0) {
    const rows = removed.map(({ item, src, dest, moves }): DeletedRow => ({
      how: 'removed',
      batch,
      at: at.toISOString().replace(/\.\d+Z$/, '+00:00'),
      reason: 'owner: deleted in beetjuice',
      item_id: item.id,
      mb_trackid: item.mb_trackid ?? '',
      isrc: (item.isrc ?? '').toUpperCase().replace(/-/g, ''),
      mb_albumid: item.mb_albumid ?? '',
      artist: item.artist,
      albumartist: item.albumartist,
      title: item.title,
      album: item.album,
      length: item.length,
      explicit: explicit.get(item.id) ?? null,
      path: item.path,
      quarantined_to: moves.some(m => m.from === src)
        ? path.join(quarantineLabel(), path.relative(quarantinePath(), dest))
        : null,
      ...(carriedTo.has(item.id) ? { carried_to: carriedTo.get(item.id) } : {}),
    }))
    await fs.appendFile(deletionLog(), rows.map(r => JSON.stringify(r) + '\n').join(''))
    await pruneEmptyDirs(removed.map(p => path.dirname(p.src)))
  }

  if (kept.size > 0) {
    throw new Error(`${kept.size} of ${items.length} tracks not deleted, files left in place: ${String(failure ?? 'beets kept them')}${carryNote}`)
  }
  const quarantined = removed.filter(p => p.moves.some(m => m.from === p.src)).length
  logger.info(`${batch}: ${removed.length} tracks removed, ${quarantined} files quarantined`)
  return { removed: removed.length, quarantined }
}

/** Newest first. */
export async function readDeleted(): Promise<DeletedRow[]> {
  const text = await fs.readFile(deletionLog(), 'utf8').catch(ignoreMissing)
  const rows: DeletedRow[] = []
  for (const line of (text ?? '').split('\n')) {
    if (!line) continue
    try {
      const row = JSON.parse(line) as DeletedRow
      if (row.how === 'removed') rows.push(row)
    } catch {
      // a half-written last line
    }
  }
  return rows.reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

/** Never move a file we couldn't record. */
export async function checkLog(): Promise<void> {
  await fs.mkdir(quarantinePath(), { recursive: true })
  await (await fs.open(deletionLog(), 'a')).close()
}

async function move(p: Planned, from: string, to: string): Promise<void> {
  if (!(await exists(from))) return
  await fs.mkdir(path.dirname(to), { recursive: true })
  await moveFile(from, to)
  p.moves.push({ from, to })
}

/** rename() overwrites silently, so pick a name that isn't taken. */
async function freePath(dest: string): Promise<string> {
  const ext = path.extname(dest)
  let candidate = dest
  for (let n = 2; await exists(candidate); n++) candidate = `${dest.slice(0, dest.length - ext.length)} (${n})${ext}`
  return candidate
}

async function pruneEmptyDirs(dirs: string[]): Promise<void> {
  const root = path.resolve(libraryPath())
  for (let dir of new Set(dirs)) {
    while (inside(root, dir)) {
      try {
        await fs.rmdir(dir) // fails unless empty
      } catch {
        break
      }
      dir = path.dirname(dir)
    }
  }
}

const inside = (root: string, p: string) => p.startsWith(root.replace(/\/+$/, '') + '/')
const withExt = (file: string, ext: string) => file.slice(0, file.length - path.extname(file).length) + ext

function ignoreMissing(err: NodeJS.ErrnoException): undefined {
  if (err.code === 'ENOENT') return undefined
  throw err
}
