import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { beetsDelete } from '../services/beets.js'
import { existingIds, explicitFlags, getLibrary, itemsSharingFiles } from '../services/library.js'
import { carryoverBody, holdApplyLock, navidromeDb, prepareCarry, unfinishedJournals, type Removal } from './carryover.js'
import { fileKey, libraryPath, musicPath, resolvePath } from './files.js'
import { logger } from './logger.js'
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

export function quarantineItems(resolve: () => Promise<{ items: Item[]; removal: Removal }>): Promise<{ removed: number; quarantined: number }> {
  const run = queue.then(async () => {
    const { items, removal } = await resolve()
    return removeNow(items, removal)
  })
  queue = run.catch(() => {})
  return run
}

interface Move { from: string; to: string }
interface Planned { item: Item; src: string; dest: string; moves: Move[] }

async function removeNow(items: Item[], removal: Removal) {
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

  const at = new Date()
  const batch = `${at.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${randomBytes(4).toString('hex')}-beetjuice`

  // Check every path before touching any file
  const plan: Planned[] = []
  for (const item of items) {
    const src = path.resolve(resolvePath(item.path))
    const real = await fs.realpath(src).catch(ignoreMissing)
    if (!inside(path.resolve(libraryPath()), src) || (real && !inside(root, real))) {
      throw new Error(`refused: ${src} is not in the library folder`)
    }
    plan.push({ item, src, dest: path.join(quarantinePath(), batch, path.relative(path.resolve(libraryPath()), src)), moves: [] })
  }

  // music-apply renders playlists under its lock: hold it from the first read of a playlist file
  // until the delete has settled, so neither overwrites the other
  const release = navidromeDb() ? await holdApplyLock() : undefined
  try {
    // Until someone has checked an unfinished carry-over, nothing is deleted
    const open = await unfinishedJournals(quarantinePath())
    if (open.length > 0) {
      throw new Error(`an earlier carry-over did not finish (${open.join(', ')}); check Navidrome against it, then set its "state" to "done"`)
    }

    // Ratings and playlist spots go to the copy that stays first; if that fails, nothing moves
    const carry = await prepareCarry(items, removal, (await getLibrary()).items)
    try {
      return await moveAndRemove(items, plan, batch, at, carry)
    } finally {
      carry?.close()
    }
  } finally {
    await release?.()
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

  // The database decides: whatever is still in it gets its files back
  const kept = existingIds(items.map(i => i.id))
  const removed = plan.filter(p => !kept.has(p.item.id))
  // By path, not by entry: when two entries in this batch share a file, only the first one moved it
  const keptFiles = new Set(plan.filter(p => kept.has(p.item.id)).map(p => fileKey(p.item.path)))
  for (const p of plan) {
    if (keptFiles.has(fileKey(p.item.path))) for (const m of p.moves.splice(0).reverse()) await rename(m.to, m.from)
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
  await rename(from, to)
  p.moves.push({ from, to })
}

async function rename(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL)
    await fs.rm(from)
  }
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
const exists = (file: string) => fs.lstat(file).then(() => true, () => false)

function ignoreMissing(err: NodeJS.ErrnoException): undefined {
  if (err.code === 'ENOENT') return undefined
  throw err
}
