import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beetsPaths, explicitFlags } from '../services/library.js'
import { libraryPath, resolvePath, writeAtomic } from './files.js'
import type { Item } from '../types/beets.js'

/**
 * Before a duplicate is quarantined, the copy that stays takes over what the removed copy had in
 * Navidrome: rating (highest), heart, play count and last play, and its place in every playlist.
 * Navidrome's database is written directly (the Subsonic API can't set play counts, and scrobbling
 * would forward plays to ListenBrainz). Playlist .m3u files, and the saved playlist specs music-apply
 * renders them from, are rewritten the same way, or the next scan or render would undo the change.
 *
 * Every operation keeps a journal (pending -> committed -> done). One left unfinished means the
 * Navidrome side may not match the library, and further carry-over is refused until someone checks it.
 */

export const navidromeDb = () => process.env.NAVIDROME_DB_PATH || ''
const navidromeLibrary = () => Number(process.env.NAVIDROME_LIBRARY_ID || 7)
export const specsPath = () => process.env.PLAYLIST_SPECS_PATH || '/playlist-specs'
/** music-apply holds this (flock) for its whole run, renders included. */
export const applyLock = () => process.env.MUSIC_APPLY_LOCK || '/apply.lock'

/** music-apply is running, so nothing was changed. */
export class LockBusyError extends Error {
  constructor() {
    super('music-apply is running, try again in a minute')
  }
}

/**
 * Take music-apply's lock, so it can't render playlists while beetjuice reads and rewrites them.
 * A `flock` child holds it until the returned release is called (or beetjuice exits). Retries
 * briefly, then fails.
 */
export async function holdApplyLock(attempts = 5): Promise<() => Promise<void>> {
  for (let attempt = 1; ; attempt++) {
    const child = spawn('flock', ['-n', applyLock(), 'sh', '-c', 'echo locked; exec cat >/dev/null'])
    let stderr = ''
    child.stderr.on('data', d => { stderr += d })
    const code = await new Promise<number | string>(resolve => {
      child.stdout.once('data', () => resolve('locked'))
      child.once('exit', c => resolve(c ?? -1))
      child.once('error', err => resolve(String(err)))
    })
    if (code === 'locked') return () => new Promise(r => { child.once('exit', () => r()); child.stdin.end() })
    if (code !== 1 || stderr) throw new Error(`can't take music-apply's lock ${applyLock()}: ${stderr.trim() || code}`)
    if (attempt >= attempts) throw new LockBusyError()
    await new Promise(r => setTimeout(r, 300))
  }
}

/** What the user asked to delete, which decides where the copy that stays is looked for. */
export interface Removal {
  /**
   * track: one track. albums: whole albums. claude-song / claude-album: copies from Claude's pass,
   * whose other copies are given in `pool`.
   */
  mode: 'track' | 'albums' | 'claude-song' | 'claude-album'
  /** albums: the tracks of each album. */
  albums?: Item[][]
  /** claude-*: tracks of the copies that stay. */
  pool?: Item[]
  /** albums: the Duplicates page says these albums have other copies. */
  groupHasOthers?: boolean
  /** The user's choice per removed track id; null = delete without carrying anything over. */
  keepers?: Record<string, number | null>
  /** Tracks the user was shown as having no other copy, and deletes anyway. */
  allowUnmatched?: number[]
}

export interface Brief { id: number; title: string; artist: string; album: string; format: string; length: number; explicit: string | null; path: string }

/** Sent to the browser as HTTP 409, so the user can pick the copies that stay. */
export class CarryoverError extends Error {
  constructor(public needsKeeper: { item: Brief; candidates: Brief[] }[], public unmatched: Brief[]) {
    super(needsKeeper.length > 0
      ? 'Choose which copy keeps the ratings and playlist spots.'
      : 'Some tracks have ratings or playlist spots and no other copy to move them to.')
  }
}

export interface Pair { item: Item; keeper: Item; from?: string; to: string }

interface Mf { id: string; missing: number }
interface M3uTrack { line: number; extinf?: number; itemId?: number; style: 'abs' | 'm3u' | 'lib' }
interface M3u { file: string; lines: string[]; eol: string; tracks: M3uTrack[] }
interface SpecEntry { rec_key: string; item_id?: number; explicit?: number | null; [k: string]: unknown }
interface Spec { file: string; text: string; data: { name: string; entries: SpecEntry[]; [k: string]: unknown } }
type Row = Record<string, unknown>

interface Ann { plays: number; played: unknown; rating: number; starred: number; starred_at: unknown; rated_at: unknown }
/** One keeper's annotation for one user: what it was, what each removed copy brought, what was written. */
interface AnnChange { user: string; item: string; baseRow: Row | null; base: Ann; parts: { item: number; a: Ann }[]; wrote: Ann }
interface PlChange { id: string; meta: Row; before: Row[]; wrote: Row[] }
interface FileChange { file: string; before: string; wrote: string }
interface Changes { annotations: AnnChange[]; playlists: PlChange[]; files: FileChange[] }

export interface Carry {
  pairs: Pair[]
  /** Write everything, journaled in `journal`. Fails without leaving anything changed, or leaves the journal unfinished. */
  apply(journal: string): Promise<void>
  /**
   * The delete went only part way: take back this operation's own changes for every pair whose
   * track is still in the library, against what Navidrome and the files hold now, then mark the
   * journal done. On any failure the journal stays unfinished.
   */
  settle(gone: Set<number>): Promise<void>
  close(): void
}

const FIX_DB = 'On the host, give Navidrome\'s database to group 100 and make it group-writable: '
  + 'chgrp 100 navidrome.db navidrome.db-wal navidrome.db-shm && chmod g+w navidrome.db navidrome.db-wal navidrome.db-shm'
const FIX_SPECS = 'On the host: chgrp -R 100 <music-apply>/state/playlists && chmod -R g+w <music-apply>/state/playlists'

/**
 * Fails, with the fix in the message, if carry-over is configured but Navidrome's database or the
 * playlist specs can't be written by beetjuice.
 */
export async function checkCarry(): Promise<string> {
  const file = navidromeDb()
  if (!file) return 'off'
  const who = `beetjuice (uid ${process.getuid?.()}, gid ${process.getgid?.()})`
  await fs.access(file, fs.constants.R_OK | fs.constants.W_OK).catch(err => {
    throw new Error(`${file} is not writable by ${who}: ${err.code}. ${FIX_DB}`)
  })
  for (const side of [`${file}-wal`, `${file}-shm`]) {
    const exists = await fs.access(side).then(() => true, () => false)
    await fs.access(exists ? side : path.dirname(file), fs.constants.W_OK).catch(() => {
      throw new Error(`${exists ? side : `${path.dirname(file)} (to create ${path.basename(side)})`} is not writable by ${who}. ${FIX_DB}`)
    })
  }
  const db = openDb(file)
  try {
    db.exec('BEGIN IMMEDIATE') // a real write lock, not just permission bits
    db.exec('ROLLBACK')
  } catch (err) {
    throw new Error(`can't write ${file}: ${String(err)}. ${FIX_DB}`)
  } finally {
    db.close()
  }
  await fs.access(specsPath(), fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK).catch(err => {
    throw new Error(`playlist specs folder ${specsPath()} is not writable by ${who}: ${err.code}. ${FIX_SPECS}`)
  })
  return `${file} (library ${navidromeLibrary()}), playlist specs in ${specsPath()}`
}

function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout = 15000')
  return db
}

/** Journals of operations that didn't finish. Each one blocks further carry-over until checked. */
export async function unfinishedJournals(quarantineDir: string): Promise<string[]> {
  const absent = (err: NodeJS.ErrnoException) => err.code === 'ENOENT' || err.code === 'ENOTDIR'
  const dirs = await fs.readdir(quarantineDir).catch(err => {
    if (absent(err)) return [] as string[]
    throw err
  })
  const out: string[] = []
  for (const d of dirs) {
    const file = path.join(quarantineDir, d, 'carryover.json')
    // Only a missing journal is no journal; one that can't be read may hide a committed carry-over
    const text = await fs.readFile(file, 'utf8').catch(err => absent(err) ? undefined : '')
    if (text === undefined) continue
    let state: unknown
    try {
      state = JSON.parse(text).state
    } catch {
      state = 'unreadable'
    }
    if (state !== 'done' && state !== 'rolled back') out.push(file)
  }
  return out
}

async function writeJournal(file: string, body: object): Promise<void> {
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, JSON.stringify(body, null, 1))
  await fs.rename(tmp, file)
}

/**
 * Read-only pre-flight: works out the copy that stays for every removed track that has something
 * to pass on, and checks that every write can be made. Undefined when carry-over isn't configured.
 * `avoid`: tracks queued for deletion, so not offered as the copy that stays.
 */
export async function prepareCarry(items: Item[], removal: Removal, library: Item[], avoid: Set<number> = new Set()): Promise<Carry | undefined> {
  if (!navidromeDb()) return undefined
  await checkCarry()
  const db = openDb(navidromeDb())
  try {
    const ctx = await context(db, library, items, avoid)
    const keepable = library.filter(i => !avoid.has(i.id))
    const pairs = choose(ctx, items, removal, keepable)
    await resolveIds(ctx, pairs)
    const c = compute(ctx, pairs) // throws if any write can't be made
    for (const f of c.files) {
      await fs.access(path.dirname(f.file), fs.constants.W_OK | fs.constants.X_OK).catch(() => {
        throw new Error(`${path.dirname(f.file)} is not writable by beetjuice, so ${path.basename(f.file)} can't be updated. `
          + (f.file.startsWith(path.resolve(specsPath())) ? FIX_SPECS : 'Make the folder group-writable for group 100.'))
      })
    }
    return carrier(ctx, pairs, () => choose(ctx, items, removal, keepable))
  } catch (err) {
    db.close()
    throw err
  }
}

interface Ctx {
  db: DatabaseSync
  byPath: Map<string, Item>
  specs: Spec[]
  explicit: Map<number, string>
  /** Every playlist file that may hold a track: Navidrome-synced ones and the rendered _playlists folder. */
  m3us: Map<string, { text: string; m3u: M3u }>
  /** Recording keys still in the library once this delete is done. */
  remaining: Set<string>
}

async function context(db: DatabaseSync, library: Item[], items: Item[], avoid: Set<number>): Promise<Ctx> {
  const byPath = new Map(library.map(i => [absPath(i).normalize('NFC'), i]))
  const removing = new Set([...avoid, ...items.map(i => i.id)])
  const remaining = new Set(library.filter(i => !removing.has(i.id)).map(recKey).filter(k => k !== undefined))
  const ctx: Ctx = { db, byPath, specs: [], explicit: new Map(), m3us: new Map(), remaining }
  const rendered = path.resolve(libraryPath(), '_playlists')
  const files = new Set((await fs.readdir(rendered).catch(() => [] as string[])).filter(f => /\.m3u8?$/i.test(f)).map(f => path.join(rendered, f)))
  for (const r of db.prepare(`SELECT DISTINCT p.path FROM playlist p WHERE p.sync AND p.path <> '' AND NOT ${SMART}`).all()) {
    files.add(path.resolve(String(r.path)))
  }
  for (const file of files) await readM3u(ctx, file)

  for (const name of (await fs.readdir(specsPath())).filter(f => f.endsWith('.json')).sort()) {
    const file = path.join(specsPath(), name)
    const text = await fs.readFile(file, 'utf8')
    let data: Spec['data']
    try {
      data = JSON.parse(text)
    } catch (err) {
      throw new Error(`playlist spec ${file} can't be read: ${String(err)}`)
    }
    if (!Array.isArray(data?.entries)) throw new Error(`playlist spec ${file} has no entries list`)
    ctx.specs.push({ file, text, data })
  }
  return ctx
}

function choose(ctx: Ctx, items: Item[], removal: Removal, library: Item[]): Pair[] {
  const removing = new Set(items.map(i => i.id))
  const claude = removal.mode === 'claude-song' || removal.mode === 'claude-album'
  const pool = (claude ? removal.pool ?? [] : library).filter(i => !removing.has(i.id))
  const find = removal.mode === 'claude-song' ? () => pool : matcher(pool, !claude)
  const candidates = new Map(items.map(i => [i.id, find(i)]))
  for (const [k, v] of explicitFlags([...items, ...[...candidates.values()].flat()].map(i => i.id))) ctx.explicit.set(k, v)
  const allowed = new Set(removal.allowUnmatched ?? [])

  // An album with no copy anywhere goes as today; one whose tracks partly match another copy is a duplicate
  const albumHasCopy = new Map<number, boolean>()
  for (const album of removal.albums ?? []) {
    const has = !!removal.groupHasOthers || album.some(t => (candidates.get(t.id) ?? []).length > 0)
    for (const t of album) albumHasCopy.set(t.id, has)
  }

  const pairs: Pair[] = []
  const needsKeeper: { item: Brief; candidates: Brief[] }[] = []
  const unmatched: Brief[] = []
  for (const item of items) {
    if (!hasData(ctx, item, mediaFile(ctx.db, item))) continue
    const cands = candidates.get(item.id) ?? []
    const wanted = removal.keepers?.[item.id]
    if (wanted === null) continue
    const chosen = cands.find(c => c.id === wanted)
    if (chosen) {
      pairs.push({ item, keeper: chosen, to: '' })
    } else if (cands.length === 0) {
      // A chosen copy that has gone since needs a fresh answer, whatever kind of delete this is
      const flag = wanted !== undefined || claude || (removal.mode === 'albums' && albumHasCopy.get(item.id))
      if (flag && !allowed.has(item.id)) unmatched.push(brief(ctx, item))
    } else if (wanted === undefined && cands.length === 1 && sameVersion(ctx, item, cands[0]) && sameIds(item, cands[0])) {
      pairs.push({ item, keeper: cands[0], to: '' })
    } else {
      // several copies, explicit against clean, conflicting ids, or the chosen copy is gone: ask
      needsKeeper.push({ item: brief(ctx, item), candidates: cands.map(c => brief(ctx, c)) })
    }
  }
  if (needsKeeper.length > 0 || unmatched.length > 0) throw new CarryoverError(needsKeeper, unmatched)
  return pairs
}

/** Navidrome ids for each pair, looked up again under the write lock; the keeper must still be there. */
async function resolveIds(ctx: Ctx, pairs: Pair[]): Promise<void> {
  const now = beetsPaths(pairs.map(p => p.keeper.id))
  for (const p of pairs) {
    if (now.get(p.keeper.id) !== p.keeper.path) throw new Error(`"${p.keeper.title}" is no longer in the library as it was; reload and try again`)
    if (!(await fs.access(absPath(p.keeper)).then(() => true, () => false))) {
      throw new Error(`"${p.keeper.title}" is not on disk (${absPath(p.keeper)}), so it can't keep the ratings`)
    }
    p.from = mediaFile(ctx.db, p.item)?.id
    const mf = mediaFile(ctx.db, p.keeper)
    if (!mf || mf.missing) throw new Error(`"${p.keeper.title}" (${p.keeper.path}) isn't in Navidrome yet; try again after its next scan`)
    p.to = mf.id
  }
}

/** Explicit and clean are different versions: never picked for the user. */
function sameVersion(ctx: Ctx, a: Item, b: Item): boolean {
  const x = ctx.explicit.get(a.id), y = ctx.explicit.get(b.id)
  return x == null || y == null || x === y
}

/** A name match whose MusicBrainz recording or ISRC says otherwise may be another recording: ask. */
function sameIds(a: Item, b: Item): boolean {
  return !(a.mb_trackid && b.mb_trackid && a.mb_trackid !== b.mb_trackid) && !(isrc(a) && isrc(b) && isrc(a) !== isrc(b))
}

/** The other copies of a track: same MusicBrainz recording, else ISRC, else same name within 3 s. */
export function matcher(pool: Item[], withArtist: boolean): (item: Item) => Item[] {
  const index = new Map<string, Item[]>()
  const add = (key: string, i: Item) => {
    const list = index.get(key)
    if (list) list.push(i)
    else index.set(key, [i])
  }
  const name = (i: Item) => norm(i.title) && (withArtist ? `${norm(i.artist)}\0${norm(i.title)}` : norm(i.title))
  for (const i of pool) {
    if (i.mb_trackid) add(`m:${i.mb_trackid}`, i)
    if (isrc(i)) add(`i:${isrc(i)}`, i)
    if (name(i)) add(`n:${name(i)}`, i)
  }
  return item => {
    if (item.mb_trackid && index.has(`m:${item.mb_trackid}`)) return index.get(`m:${item.mb_trackid}`)!
    if (isrc(item) && index.has(`i:${isrc(item)}`)) return index.get(`i:${isrc(item)}`)!
    return name(item) ? (index.get(`n:${name(item)}`) ?? []).filter(c => Math.abs((c.length ?? 0) - (item.length ?? 0)) <= 3) : []
  }
}

const norm = (s?: string) => (s ?? '').normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim()
const isrc = (i: Item) => (i.isrc ?? '').toUpperCase().replace(/-/g, '')
/** The recording key music-apply's catalog gives a track; undefined when it is name-based (not computed here). */
const recKey = (i: Item) => i.mb_trackid ? `mb:${i.mb_trackid}` : isrc(i) ? `isrc:${isrc(i)}` : undefined
const absPath = (i: Item) => path.resolve(resolvePath(i.path))
/** As musiclib.is_specialized: such copies are kept but never played from a playlist pin. */
const specialized = (i: Item) => /dsd|dsf|dff/i.test(i.format ?? '') || /vinyl|cassette/i.test(i.media ?? '') || (i.channels || 2) > 2

function brief(ctx: Ctx, i: Item): Brief {
  return { id: i.id, title: i.title, artist: i.artist, album: i.album, format: i.format, length: i.length, explicit: ctx.explicit.get(i.id) ?? null, path: i.path }
}

function mediaFile(db: DatabaseSync, item: Item): Mf | undefined {
  const rel = path.relative(path.resolve(libraryPath()), absPath(item))
  const find = db.prepare('SELECT id, missing FROM media_file WHERE library_id = ? AND path = ? ORDER BY missing')
  for (const p of new Set([rel, rel.normalize('NFC'), rel.normalize('NFD')])) {
    const row = find.get(navidromeLibrary(), p)
    if (row) return { id: String(row.id), missing: Number(row.missing) }
  }
  return undefined
}

const SMART = "(p.rules IS NOT NULL AND p.rules <> '' AND p.rules <> 'null')"
const DATA = 'AND (rating > 0 OR starred OR play_count > 0)'

function hasData(ctx: Ctx, item: Item, mf: Mf | undefined): boolean {
  if (mf) {
    if (ctx.db.prepare(`SELECT 1 FROM annotation WHERE item_id = ? AND item_type = 'media_file' ${DATA}`).get(mf.id)) return true
    if (ctx.db.prepare(`SELECT 1 FROM playlist_tracks t JOIN playlist p ON p.id = t.playlist_id
      WHERE t.media_file_id = ? AND NOT ${SMART}`).get(mf.id)) return true
  }
  // A playlist file Navidrome hasn't imported yet still counts
  for (const { m3u } of ctx.m3us.values()) if (m3u.tracks.some(t => t.itemId === item.id)) return true
  return ctx.specs.some(s => s.data.entries.some(e => affects(ctx, e, item) || mayBe(e, item)))
}

/**
 * Whether a spec entry loses this track when it goes, by the renderer's rules (catalog.playlist_copy):
 * a pinned entry plays only its item; an unpinned one plays the best remaining copy of its recording,
 * so it is only affected when no other copy of that recording stays.
 */
function affects(ctx: Ctx, e: SpecEntry, item: Item): boolean {
  // A pin is the renderer's only if the recording and version still match: else it is stale (a reused id)
  if (e.item_id !== undefined) {
    return e.item_id === item.id && e.rec_key === recKey(item) && (e.explicit == null || String(ctx.explicit.get(item.id)) === String(e.explicit))
  }
  return e.rec_key === recKey(item) && !ctx.remaining.has(e.rec_key)
}

/**
 * An entry that can't be checked here: the track has no MusicBrainz id or ISRC (its key is name-based),
 * and the entry is pinned to it, or is an unpinned name-based entry its length bucket doesn't rule out.
 */
function mayBe(e: SpecEntry, item: Item): boolean {
  if (recKey(item)) return false
  if (e.item_id !== undefined) return e.item_id === item.id
  if (!e.rec_key.startsWith('name:')) return false
  const bucket = Number(e.rec_key.split('|').pop())
  return !Number.isFinite(bucket) || Math.abs(bucket - (item.length ?? 0) / 5) <= 0.5
}

/**
 * One rule for Navidrome's rows, .m3u lines and spec entries: a removed entry takes the keeper's
 * place, unless the keeper is already in the list (or an earlier removed entry already became it).
 * Returns the new key per position; null drops the entry.
 */
export function carryList<K>(keys: (K | undefined)[], keeperOf: (k: K) => K | undefined): (K | undefined | null)[] {
  const present = new Set(keys.filter(k => k !== undefined && keeperOf(k) === undefined))
  return keys.map(k => {
    const to = k === undefined ? undefined : keeperOf(k)
    if (to === undefined) return k
    if (present.has(to)) return null
    present.add(to)
    return to
  })
}

const annOf = (r?: Row | null): Ann => ({
  plays: Number(r?.play_count ?? 0), played: r?.play_date ?? null, rating: Number(r?.rating ?? 0),
  starred: r?.starred ? 1 : 0, starred_at: r?.starred_at ?? null, rated_at: r?.rated_at ?? null,
})

/** As music-apply's carries: rating max, heart if either, plays added, latest play. `b` is the keeper's. */
function merge(b: Ann, a: Ann): Ann {
  const played = [a.played, b.played].filter(d => d)
  return {
    plays: b.plays + a.plays,
    played: played.length ? played.reduce((x, y) => (later(y, x) ? y : x)) : null,
    rating: Math.max(a.rating, b.rating),
    starred: a.starred || b.starred,
    starred_at: a.starred || b.starred ? (b.starred ? b.starred_at : a.starred_at) : null,
    rated_at: a.rating || b.rating ? (b.rating >= a.rating ? b.rated_at : a.rated_at) : null,
  }
}

/** Navidrome keeps times as text; compare them as instants. */
const later = (a: unknown, b: unknown) => Date.parse(String(a).replace(' ', 'T')) > Date.parse(String(b).replace(' ', 'T'))

function compute(ctx: Ctx, pairs: Pair[]): Changes {
  const { db } = ctx
  const annotations = new Map<string, AnnChange>()
  const read = db.prepare("SELECT * FROM annotation WHERE user_id = ? AND item_id = ? AND item_type = 'media_file'")
  for (const p of pairs) {
    if (!p.from) continue
    for (const a of db.prepare(`SELECT * FROM annotation WHERE item_id = ? AND item_type = 'media_file' ${DATA}`).all(p.from)) {
      const user = String(a.user_id)
      const key = `${user}\0${p.to}`
      let ac = annotations.get(key)
      if (!ac) {
        const baseRow = read.get(user, p.to) ?? null
        ac = { user, item: p.to, baseRow, base: annOf(baseRow), parts: [], wrote: annOf(baseRow) }
        annotations.set(key, ac)
      }
      ac.parts.push({ item: p.item.id, a: annOf(a) })
      ac.wrote = merge(ac.wrote, annOf(a))
    }
  }

  // Playlists in Navidrome (smart ones are computed by Navidrome and left alone)
  const playlists: PlChange[] = []
  const from = pairs.filter(p => p.from)
  if (from.length > 0) {
    const ids = db.prepare(`SELECT DISTINCT t.playlist_id AS id FROM playlist_tracks t JOIN playlist p ON p.id = t.playlist_id
      WHERE t.media_file_id IN (${from.map(() => '?').join(',')}) AND NOT ${SMART}`).all(...from.map(p => p.from!))
    for (const { id } of ids) {
      const meta = db.prepare('SELECT * FROM playlist WHERE id = ?').get(String(id))!
      const before = db.prepare('SELECT * FROM playlist_tracks WHERE playlist_id = ? ORDER BY id').all(String(id))
      if (Number(meta.sync) && meta.path) {
        const file = path.resolve(String(meta.path))
        const m3u = ctx.m3us.get(file)?.m3u
        if (!m3u) throw new Error(`playlist "${meta.name}" is synced from ${file}, which can't be read`)
        for (const p of from) {
          if (before.some(r => String(r.media_file_id) === p.from) && !m3u.tracks.some(t => t.itemId === p.item.id)) {
            throw new Error(`playlist "${meta.name}" has "${p.item.title}" but ${file} has no line for it; let Navidrome rescan first`)
          }
        }
      }
      playlists.push({ id: String(id), meta, before, wrote: carryRows(before, pairs) })
    }
  }

  return { annotations: [...annotations.values()], playlists, files: fileChanges(ctx, pairs) }
}

function carryRows(rows: Row[], pairs: Pair[]): Row[] {
  const toMf = new Map(pairs.filter(p => p.from).map(p => [p.from!, p.to]))
  const next = carryList(rows.map(r => String(r.media_file_id)), k => toMf.get(k))
  const start = rows.length ? Math.min(...rows.map(r => Number(r.id))) : 1
  return rows.flatMap((r, i) => next[i] === null ? [] : [{ ...r, media_file_id: next[i] }]).map((r, i) => ({ ...r, id: start + i }))
}

/** New text of every .m3u and spec these pairs change, worked out from the text read in pre-flight. */
function fileChanges(ctx: Ctx, pairs: Pair[]): FileChange[] {
  const files: FileChange[] = []
  const toItem = new Map(pairs.map(p => [p.item.id, p.keeper]))
  for (const { text, m3u } of ctx.m3us.values()) {
    if (m3u.tracks.some(t => t.itemId !== undefined && toItem.has(t.itemId))) files.push({ file: m3u.file, before: text, wrote: rewriteM3u(m3u, toItem) })
  }

  for (const spec of ctx.specs) {
    for (const p of pairs) {
      const e = spec.data.entries.find(e => mayBe(e, p.item))
      if (e) {
        throw new Error(`playlist spec ${spec.file} has an entry (${e.rec_key}) that may be "${p.item.title}", which can't be checked: `
          + 'the track has no MusicBrainz id or ISRC. Fix that entry or remove the track from the playlist first')
      }
    }
    const hit = (e: SpecEntry) => pairs.find(p => affects(ctx, e, p.item))
    if (!spec.data.entries.some(hit)) continue
    // Unaffected unpinned entries keep their own resolution and are never merged with the keeper
    const keyOf = (e: SpecEntry, i: number): string => {
      const p = hit(e)
      return p ? `i${p.item.id}` : e.item_id !== undefined ? `i${e.item_id}` : `u${i}`
    }
    const keepers = new Map(pairs.map(p => [`i${p.item.id}`, `i${p.keeper.id}`]))
    const next = carryList(spec.data.entries.map(keyOf), k => keepers.get(k))
    const entries = spec.data.entries.flatMap((e, i) => {
      const p = hit(e)
      if (!p) return [e]
      if (next[i] === null) return []
      const key = recKey(p.keeper)
      if (!key) throw new Error(`playlist spec ${spec.file}: "${p.keeper.title}" has no MusicBrainz id or ISRC, so its entry can't point at it`)
      if (specialized(p.keeper)) {
        throw new Error(`playlist spec ${spec.file}: "${p.keeper.title}" (${p.keeper.path}) is a multichannel, DSD or vinyl/cassette copy, `
          + 'which music-apply never plays from a pinned entry; choose another copy to keep')
      }
      const out: SpecEntry = { ...e, rec_key: key, item_id: p.keeper.id }
      const flag = ctx.explicit.get(p.keeper.id)
      if (flag === '0' || flag === '1') out.explicit = Number(flag)
      else delete out.explicit
      return [out]
    })
    files.push({ file: spec.file, before: spec.text, wrote: JSON.stringify({ ...spec.data, entries }, null, 1) })
  }
  return files.filter(f => f.wrote !== f.before)
}

async function readM3u(ctx: Ctx, file: string): Promise<void> {
  const text = await fs.readFile(file, 'utf8').catch(() => undefined)
  if (text !== undefined) ctx.m3us.set(file, { text, m3u: parseM3u(file, text, ctx.byPath) })
}

export function parseM3u(file: string, text: string, byPath: Map<string, Item>): M3u {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const dir = path.dirname(file)
  const tracks: M3uTrack[] = []
  let extinf: number | undefined
  lines.forEach((raw, n) => {
    const line = raw.trim()
    if (!line) return
    if (line.startsWith('#EXTINF:')) extinf = n
    if (line.startsWith('#')) return
    const tries: [string, M3uTrack['style']][] = path.isAbsolute(line)
      ? [[line, 'abs']]
      : [[path.resolve(dir, line), 'm3u'], [path.resolve(libraryPath(), line), 'lib']]
    const hit = tries.find(([p]) => byPath.has(p.normalize('NFC')))
    tracks.push({ line: n, extinf, itemId: hit && byPath.get(hit[0].normalize('NFC'))!.id, style: hit?.[1] ?? 'm3u' })
    extinf = undefined
  })
  return { file, lines, eol, tracks }
}

export function rewriteM3u(m3u: M3u, keeperOf: Map<number, Item>): string {
  const next = carryList(m3u.tracks.map(t => t.itemId), id => keeperOf.get(id)?.id)
  const lines = [...m3u.lines] as (string | null)[]
  m3u.tracks.forEach((t, i) => {
    if (next[i] === t.itemId) return
    if (t.extinf !== undefined) lines[t.extinf] = null
    if (next[i] === null) {
      lines[t.line] = null
      return
    }
    const k = keeperOf.get(t.itemId!)!
    const target = absPath(k)
    const rel = t.style === 'abs' ? target : path.relative(t.style === 'm3u' ? path.dirname(m3u.file) : path.resolve(libraryPath()), target)
    lines[t.line] = `#EXTINF:${Math.trunc(k.length || 0)},${k.artist} - ${k.title}${m3u.eol}${rel}`
  })
  return lines.filter(l => l !== null).join(m3u.eol)
}

/** Go's time format, as Navidrome writes it. */
const ndTime = (d = new Date()) => d.toISOString().replace('T', ' ').replace('Z', '000000+00:00')
const same = (x: unknown, y: unknown) => (x ?? null) === (y ?? null)
const mfIds = (rows: Row[]) => rows.map(r => String(r.media_file_id)).join('\n')

function carrier(ctx: Ctx, pairs: Pair[], decide: () => Pair[]): Carry {
  const { db } = ctx
  let journal = ''
  let changes: Changes | undefined
  const record = async (state: string, extra: object = {}) => {
    await fs.mkdir(path.dirname(journal), { recursive: true })
    await writeJournal(journal, {
      state,
      at: new Date().toISOString(),
      pairs: pairs.map(p => ({ item: p.item.id, keeper: p.keeper.id, from: p.from, to: p.to })),
      changes,
      ...extra,
    })
  }

  const upsert = (user: string, item: string, a: Ann) => db.prepare(`INSERT INTO annotation(user_id, item_id, item_type, play_count, play_date, rating, starred, starred_at, rated_at)
      VALUES (?, ?, 'media_file', ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, item_id, item_type) DO UPDATE SET
      play_count = excluded.play_count, play_date = excluded.play_date, rating = excluded.rating,
      starred = excluded.starred, starred_at = excluded.starred_at, rated_at = excluded.rated_at`)
    .run(user, item, a.plays, sql(a.played), a.rating, a.starred, sql(a.starred_at), sql(a.rated_at))

  const putRows = (id: string, rows: Row[]) => {
    db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id)
    for (const r of rows) {
      const cols = Object.keys(r)
      db.prepare(`INSERT INTO playlist_tracks(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(k => sql(r[k])))
    }
    db.prepare(`UPDATE playlist SET updated_at = ?,
      song_count = (SELECT count(*) FROM playlist_tracks WHERE playlist_id = ?),
      duration = (SELECT coalesce(sum(m.duration), 0) FROM playlist_tracks t JOIN media_file m ON m.id = t.media_file_id WHERE t.playlist_id = ?),
      size = (SELECT coalesce(sum(m.size), 0) FROM playlist_tracks t JOIN media_file m ON m.id = t.media_file_id WHERE t.playlist_id = ?)
      WHERE id = ?`).run(ndTime(), id, id, id, id)
  }

  const rollback = () => {
    try {
      db.exec('ROLLBACK')
    } catch {
      // SQLite already rolled back
    }
  }

  /** Replace files in order; each only if it still holds `from`, checked just before its own rename. */
  const writeAll = async (list: Swap[], done: Swap[]) => {
    for (const f of list) {
      await writeAtomic(f.file, f.to, f.from)
      done.push(f)
    }
  }

  /** Put back what writeAll replaced, newest first, and read each back. '' when all are back, else why not. */
  const putBack = async (done: Swap[]): Promise<string> => {
    for (const f of [...done].reverse()) {
      try {
        await writeAtomic(f.file, f.from, f.to)
        if (await fs.readFile(f.file, 'utf8') !== f.from) throw new Error('read-back mismatch')
      } catch (err) {
        return `putting ${f.file} back failed: ${String(err)}`
      }
    }
    return ''
  }

  const verify = async (c: Changes) => {
    for (const a of c.annotations) {
      const got = annOf(db.prepare("SELECT * FROM annotation WHERE user_id = ? AND item_id = ? AND item_type = 'media_file'").get(a.user, a.item))
      if (got.plays !== a.wrote.plays || got.rating !== a.wrote.rating || got.starred !== a.wrote.starred) throw new Error(`Navidrome read-back mismatch for ${a.item}`)
    }
    for (const p of c.playlists) {
      if (mfIds(db.prepare('SELECT media_file_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY id').all(p.id)) !== mfIds(p.wrote)) {
        throw new Error(`Navidrome read-back mismatch for playlist ${p.id}`)
      }
    }
    for (const f of c.files) if (await fs.readFile(f.file, 'utf8') !== f.wrote) throw new Error(`read-back mismatch for ${f.file}`)
  }

  /** Take back this operation's changes for pairs not in `gone`, against what is there now. */
  const undo = async (gone: Set<number>) => {
    const c = changes!
    const carried = pairs.filter(p => gone.has(p.item.id))
    const done: Swap[] = []
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const a of c.annotations) {
        const want = a.parts.filter(x => gone.has(x.item)).reduce((b, x) => merge(b, x.a), a.base)
        const row = db.prepare("SELECT * FROM annotation WHERE user_id = ? AND item_id = ? AND item_type = 'media_file'").get(a.user, a.item)
        if (!row) continue // removed in Navidrome since: nothing of ours left to take back
        const cur = annOf(row)
        // Only what this operation added comes off; a play, rating or heart set since stays
        const ourRating = cur.rating === a.wrote.rating && same(cur.rated_at, a.wrote.rated_at)
        const ourHeart = cur.starred === a.wrote.starred && same(cur.starred_at, a.wrote.starred_at)
        const next: Ann = {
          plays: Math.max(0, cur.plays - (a.wrote.plays - want.plays)),
          played: same(cur.played, a.wrote.played) ? want.played : cur.played,
          rating: ourRating ? want.rating : cur.rating,
          rated_at: ourRating ? want.rated_at : cur.rated_at,
          starred: ourHeart ? want.starred : cur.starred,
          starred_at: ourHeart ? want.starred_at : cur.starred_at,
        }
        const untouched = (Object.keys(next) as (keyof Ann)[]).every(k => same(cur[k], a.wrote[k]))
        if (!a.baseRow && untouched && (Object.keys(want) as (keyof Ann)[]).every(k => same(want[k], annOf(null)[k]))) {
          db.prepare("DELETE FROM annotation WHERE user_id = ? AND item_id = ? AND item_type = 'media_file'").run(a.user, a.item)
        } else {
          upsert(a.user, a.item, next)
        }
      }
      for (const p of c.playlists) {
        const cur = db.prepare('SELECT * FROM playlist_tracks WHERE playlist_id = ? ORDER BY id').all(p.id)
        if (mfIds(cur) !== mfIds(p.wrote)) throw new Error(`playlist "${p.meta.name}" changed since the carry-over; fix it by hand`)
        putRows(p.id, carryRows(p.before, carried))
      }
      const want = new Map(fileChanges(ctx, carried).map(f => [f.file, f.wrote]))
      await writeAll(c.files.map(f => ({ file: f.file, from: f.wrote, to: want.get(f.file) ?? f.before })), done)
      db.exec('COMMIT')
    } catch (err) {
      rollback()
      const stuck = await putBack(done)
      throw new Error(stuck ? `${String(err)}; ${stuck}` : String(err))
    }
  }

  return {
    pairs,
    async apply(file) {
      journal = file
      const done: Swap[] = []
      let pending = false
      db.exec('BEGIN IMMEDIATE')
      try {
        // Decided again under the write lock, for every track being removed: a play or rating that
        // arrived since pre-flight counts, and a question it raises is asked before anything changes
        const now = decide()
        await resolveIds(ctx, now)
        pairs.splice(0, pairs.length, ...now)
        if (pairs.length === 0) {
          rollback()
          return
        }
        changes = compute(ctx, pairs)
        const c = changes
        await record('pending')
        pending = true
        for (const a of c.annotations) upsert(a.user, a.item, a.wrote)
        for (const p of c.playlists) putRows(p.id, p.wrote)
        // Files are replaced while the transaction is open, so a failed write rolls back the database too
        await writeAll(c.files.map(f => ({ file: f.file, from: f.before, to: f.wrote })), done)
        db.exec('COMMIT')
      } catch (err) {
        rollback()
        const stuck = await putBack(done)
        if (pending) await record(stuck ? 'pending' : 'rolled back', { error: `${String(err)}${stuck ? `; ${stuck}` : ''}` }).catch(() => {})
        if (stuck) throw new Error(`${String(err)}; ${stuck}; see ${journal}`)
        throw err
      }
      try {
        await verify(changes)
      } catch (err) {
        await undo(new Set()).then(() => record('rolled back', { error: String(err) }), e => record('committed', { error: `${err}; undo failed: ${e}` }))
        throw err
      }
      await record('committed')
    },
    async settle(gone) {
      if (!changes) return
      try {
        if (pairs.some(p => !gone.has(p.item.id))) await undo(gone)
        await record('done', { gone: [...gone] })
      } catch (err) {
        await record('committed', { gone: [...gone], error: `undo failed: ${String(err)}` }).catch(() => {})
        throw err
      }
    },
    close: () => db.close(),
  }
}

interface Swap { file: string; from: string; to: string }

/** node:sqlite takes null, numbers, bigints, strings and bytes. */
function sql(v: unknown): null | number | bigint | string | Uint8Array {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string' || v instanceof Uint8Array) return v
  return String(v)
}

/** The user's answers from the browser, as sent with a delete. */
export function carryOptions(body: unknown): Pick<Removal, 'keepers' | 'allowUnmatched'> {
  const b = (body ?? {}) as { keepers?: unknown; allowUnmatched?: unknown }
  const keepers: Record<string, number | null> = {}
  if (b.keepers && typeof b.keepers === 'object') {
    for (const [k, v] of Object.entries(b.keepers)) if (v === null || Number.isInteger(v)) keepers[k] = v as number | null
  }
  const allowUnmatched = Array.isArray(b.allowUnmatched) ? b.allowUnmatched.filter(Number.isInteger) as number[] : []
  return { keepers, allowUnmatched }
}

/** HTTP 409 body for a delete that needs the user's answer first (distinct from a stale page's 409). */
export function carryoverBody(err: unknown) {
  if (!(err instanceof CarryoverError)) return undefined
  return { code: 'carryover', error: err.message, needsKeeper: err.needsKeeper, unmatched: err.unmatched }
}
