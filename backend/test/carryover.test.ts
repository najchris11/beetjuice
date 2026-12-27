import { after, beforeEach, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { carryList, carryoverBody, CarryoverError, checkCarry, unfinishedJournals, type Removal } from '../dist/lib/carryover.js'
import { cancelJob, deleteOrQueue, drain, quarantineItems, retryJob, StaleError } from '../dist/lib/quarantine.js'
import { queueFile, readJobs, visibleLibrary } from '../dist/lib/queue.js'
import claudeRoutes, { sameTrack } from '../dist/routes/claudePass.js'
import { getLibrary } from '../dist/services/library.js'
import albumRoutes from '../dist/routes/albums.js'
import duplicateRoutes from '../dist/routes/duplicates.js'
import itemRoutes from '../dist/routes/items.js'
import queueRoutes from '../dist/routes/queue.js'
import statsRoutes from '../dist/routes/stats.js'
import express from 'express'
import type { Item } from '../src/types/beets.js'

// Navidrome 0.65.0's tables, checked in next to this test
const NAVIDROME = fs.readFileSync(new URL('./fixtures/navidrome.sql', import.meta.url), 'utf8')

interface T {
  id: number; title: string; album: string; artist?: string; album_id?: number | null; track?: number; length?: number
  mb?: string; isrc?: string; explicit?: string; nd?: boolean; file?: string; channels?: number
}

let root: string
let nd: DatabaseSync
let beets: DatabaseSync
let keepIds = new Set<number>() // the fake beets web plugin refuses to delete these
let onDelete: (() => void) | undefined // runs when beets is asked to delete, i.e. after the carry-over

const server = http.createServer((req, res) => {
  const ids = (req.url ?? '').replace('/item/', '').split(',').map(Number).filter(id => !keepIds.has(id))
  if (req.method === 'DELETE') onDelete?.()
  if (req.method === 'DELETE' && ids.length) {
    const db = new DatabaseSync(path.join(root, 'beets', 'library.db'))
    db.exec(`DELETE FROM items WHERE id IN (${ids.join(',')})`)
    db.close()
  }
  res.end('{}')
})
await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
process.env.BEETS_API_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
const roots: string[] = []
after(() => {
  server.close()
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true })
})

const lib = () => path.join(root, 'music', 'clean')
const rel = (t: T) => t.file ?? `${t.artist ?? 'Artist'}/${t.album}/${String(t.track ?? 1).padStart(2, '0')} ${t.title}.flac`
const specFile = (name: string) => path.join(root, 'specs', `${name}.json`)
const m3uFile = (name: string) => path.join(lib(), '_playlists', `${name}.m3u`)

function setup(tracks: T[]) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-carry-'))
  roots.push(root)
  for (const d of ['beets', 'navidrome', 'specs', 'music/clean/_playlists']) fs.mkdirSync(path.join(root, d), { recursive: true })
  Object.assign(process.env, {
    MUSIC_PATH: path.join(root, 'music'),
    BEETS_LIBRARY_PATH: lib(),
    BEETS_DB_PATH: path.join(root, 'beets', 'library.db'),
    NAVIDROME_DB_PATH: path.join(root, 'navidrome', 'navidrome.db'),
    NAVIDROME_LIBRARY_ID: '7',
    PLAYLIST_SPECS_PATH: path.join(root, 'specs'),
    MUSIC_APPLY_LOCK: path.join(root, 'apply.lock'),
  })
  fs.writeFileSync(process.env.MUSIC_APPLY_LOCK!, '')
  delete process.env.QUARANTINE_PATH
  delete process.env.DELETION_LOG
  keepIds = new Set()
  onDelete = undefined

  beets = new DatabaseSync(process.env.BEETS_DB_PATH!)
  beets.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT, artist TEXT, albumartist TEXT, album TEXT, album_id INTEGER,
    track INTEGER, disc INTEGER, year INTEGER, genres TEXT, format TEXT, bitrate INTEGER, samplerate INTEGER, bitdepth INTEGER,
    length REAL, path BLOB, mb_trackid TEXT, mb_albumid TEXT, isrc TEXT, label TEXT, albumtype TEXT, media TEXT, disctotal INTEGER, channels INTEGER);
    CREATE TABLE albums (id INTEGER PRIMARY KEY, album TEXT, albumartist TEXT, year INTEGER, genres TEXT, mb_albumid TEXT,
    label TEXT, albumtype TEXT, disctotal INTEGER);
    CREATE TABLE item_attributes (id INTEGER PRIMARY KEY, entity_id INTEGER, key TEXT, value TEXT);`)
  nd = new DatabaseSync(process.env.NAVIDROME_DB_PATH!)
  nd.exec('PRAGMA journal_mode = WAL')
  nd.exec(NAVIDROME)

  const albums = new Set<number>()
  for (const t of tracks) {
    const file = path.join(lib(), rel(t))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `audio ${t.id}`)
    const albumId = t.album_id === undefined ? 100 + t.id : t.album_id
    if (albumId != null && !albums.has(albumId)) {
      albums.add(albumId)
      beets.prepare('INSERT INTO albums (id, album, albumartist, year, genres, mb_albumid) VALUES (?, ?, ?, 2020, ?, ?)')
        .run(albumId, t.album, t.artist ?? 'Artist', '', '')
    }
    beets.prepare(`INSERT INTO items (id, title, artist, albumartist, album, album_id, track, disc, year, genres, format, bitrate,
      samplerate, bitdepth, length, path, mb_trackid, mb_albumid, isrc, channels) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 2020, '', 'FLAC', 900000, 44100, 16, ?, ?, ?, '', ?, ?)`)
      .run(t.id, t.title, t.artist ?? 'Artist', t.artist ?? 'Artist', t.album, albumId, t.track ?? 1, t.length ?? 200,
        Buffer.from(rel(t)), t.mb ?? '', t.isrc ?? '', t.channels ?? 2)
    if (t.explicit !== undefined) beets.prepare("INSERT INTO item_attributes (entity_id, key, value) VALUES (?, 'explicit', ?)").run(t.id, t.explicit)
    if (t.nd !== false) {
      nd.prepare(`INSERT INTO media_file (id, path, title, album, artist, duration, size, library_id) VALUES (?, ?, ?, ?, ?, ?, ?, 7)`)
        .run(`mf${t.id}`, rel(t).normalize('NFD'), t.title, t.album, t.artist ?? 'Artist', t.length ?? 200, 1000 + t.id)
    }
  }
}

function annotate(id: number, a: { user?: string; plays?: number; played?: string; rating?: number; starred?: boolean; starred_at?: string; rated_at?: string }) {
  nd.prepare(`INSERT INTO annotation (user_id, item_id, item_type, play_count, play_date, rating, starred, starred_at, rated_at)
    VALUES (?, ?, 'media_file', ?, ?, ?, ?, ?, ?)`).run(a.user ?? 'u1', `mf${id}`, a.plays ?? 0, a.played ?? null, a.rating ?? 0,
    a.starred ? 1 : 0, a.starred_at ?? null, a.rated_at ?? null)
}

function playlist(id: string, ids: number[], opts: { sync?: boolean; rules?: string; name?: string; start?: number } = {}) {
  const file = opts.sync ? m3uFile(opts.name ?? id) : ''
  nd.prepare(`INSERT INTO playlist (id, name, song_count, path, sync, rules, updated_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01 00:00:00+00:00')`)
    .run(id, opts.name ?? id, ids.length, file, opts.sync ? 1 : 0, opts.rules ?? null)
  ids.forEach((t, i) => nd.prepare('INSERT INTO playlist_tracks (id, playlist_id, media_file_id) VALUES (?, ?, ?)').run((opts.start ?? 1) + i, id, `mf${t}`))
}

function writeM3u(name: string, tracks: T[]) {
  const lines = ['#EXTM3U', `#PLAYLIST:${name}`]
  for (const t of tracks) lines.push(`#EXTINF:${t.length ?? 200},${t.artist ?? 'Artist'} - ${t.title}`, `../${rel(t)}`)
  fs.writeFileSync(m3uFile(name), lines.join('\n') + '\n')
}

const writeSpec = (name: string, entries: object[]) =>
  fs.writeFileSync(specFile(name), JSON.stringify({ name, entries, batch: 'b1', saved: 'then' }, null, 1))
const readSpec = (name: string) => JSON.parse(fs.readFileSync(specFile(name), 'utf8'))
const rows = (pl: string) => nd.prepare('SELECT id, media_file_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY id').all(pl)
  .map(r => `${r.id}:${r.media_file_id}`)
const ann = (id: number, user = 'u1') => nd.prepare("SELECT * FROM annotation WHERE user_id = ? AND item_id = ? AND item_type = 'media_file'").get(user, `mf${id}`)
const inBeets = (id: number) => !!beets.prepare('SELECT id FROM items WHERE id = ?').get(id)
const onDisk = (t: T) => fs.existsSync(path.join(lib(), rel(t)))

async function items(...ids: number[]): Promise<Item[]> {
  const all = (await getLibrary()).items
  return ids.map(id => all.find(i => i.id === id)).filter(i => i !== undefined)
}
/** As the routes do: the tracks are looked up when the delete's turn in the queue comes. */
async function del(ids: number[], removal: Removal) {
  return quarantineItems(async () => ({ items: await items(...ids), removal }))
}
async function delAlbums(albumIds: number[], extra: Partial<Removal> = {}) {
  return quarantineItems(async () => {
    const { byAlbum } = await getLibrary()
    const albums = albumIds.map(id => byAlbum.get(id)!)
    return { items: albums.flat(), removal: { mode: 'albums', albums, ...extra } }
  })
}
const quarantine = () => path.join(root, 'music', '_quarantine')
const journals = () => fs.readdirSync(quarantine()).filter(d => fs.existsSync(path.join(quarantine(), d, 'carryover.json')))
  .map(d => JSON.parse(fs.readFileSync(path.join(quarantine(), d, 'carryover.json'), 'utf8')))
async function asks(p: Promise<unknown>): Promise<CarryoverError> {
  try {
    await p
  } catch (err) {
    if (err instanceof CarryoverError) return err
    throw err
  }
  throw new Error('expected a carry-over question')
}

describe('carryList', () => {
  const k = (m: Record<string, string>) => (x: string) => m[x]
  test('replaces in place, drops when the keeper is there or already took a place', () => {
    assert.deepEqual(carryList(['a', 'r', 'b'], k({ r: 'k' })), ['a', 'k', 'b'])
    assert.deepEqual(carryList(['k', 'r', 'b'], k({ r: 'k' })), ['k', null, 'b'])
    assert.deepEqual(carryList(['r1', 'x', 'r2'], k({ r1: 'k', r2: 'k' })), ['k', 'x', null])
    assert.deepEqual(carryList(['r', 'x', 'r'], k({ r: 'k' })), ['k', 'x', null])
    assert.deepEqual(carryList([undefined, 'r'], k({ r: 'k' })), [undefined, 'k'])
  })
})

describe('carry-over before quarantine', () => {
  beforeEach(() => { nd?.isOpen && nd.close(); beets?.isOpen && beets.close() })

  test('merges ratings, hearts and plays into the keeper, per user', async () => {
    setup([{ id: 1, title: 'Song', album: 'A', mb: 'rec1' }, { id: 2, title: 'Song', album: 'B', mb: 'rec1' }])
    annotate(1, { plays: 5, played: '2026-03-01 10:00:00+00:00', rating: 4, rated_at: '2026-01-01', starred: true, starred_at: '2026-02-02' })
    annotate(2, { plays: 2, played: '2026-04-01 10:00:00+00:00', rating: 3, rated_at: '2025-01-01' })
    annotate(1, { user: 'u2', plays: 1, played: '2025-01-01 00:00:00+00:00' })
    const r = await del([1], { mode: 'track' })
    assert.equal(r.removed, 1)
    const a = ann(2)!
    assert.equal(a.play_count, 7)
    assert.equal(a.rating, 4)
    assert.equal(a.rated_at, '2026-01-01')
    assert.equal(a.starred, 1)
    assert.equal(a.starred_at, '2026-02-02')
    assert.equal(a.play_date, '2026-04-01 10:00:00+00:00')
    assert.equal(ann(2, 'u2')!.play_count, 1)
    assert.equal(ann(1)!.play_count, 5, 'the removed entry is left as it was')
    assert.equal(inBeets(1), false)
    const log = fs.readFileSync(path.join(root, 'music', '_quarantine', 'deleted.jsonl'), 'utf8')
    assert.equal(JSON.parse(log).carried_to, 2)
    const batch = fs.readdirSync(path.join(root, 'music', '_quarantine')).find(f => f.endsWith('-beetjuice'))!
    assert.ok(fs.existsSync(path.join(root, 'music', '_quarantine', batch, 'carryover.json')))
  })

  test('keeper takes the same playlist position; no double entry; renumbered; counts recomputed; smart left alone', async () => {
    setup([
      { id: 1, title: 'Gone', album: 'A', mb: 'rec1' }, { id: 2, title: 'Gone', album: 'B', mb: 'rec1', length: 210 },
      { id: 3, title: 'Other', album: 'C' }, { id: 4, title: 'Gone again', album: 'D', mb: 'rec4' }, { id: 5, title: 'Gone again', album: 'E', mb: 'rec4' },
    ])
    playlist('p1', [3, 1, 3], { start: 0 })
    playlist('p2', [2, 1, 3])
    playlist('p3', [1, 4, 5])
    playlist('smart', [1], { rules: '{"all":[]}' })
    await del([1, 4], { mode: 'albums', albums: [[(await items(1))[0]], [(await items(4))[0]]] })
    assert.deepEqual(rows('p1'), ['0:mf3', '1:mf2', '2:mf3'])
    assert.deepEqual(rows('p2'), ['1:mf2', '2:mf3'])
    assert.deepEqual(rows('p3'), ['1:mf2', '2:mf5'])
    assert.deepEqual(rows('smart'), ['1:mf1'])
    const p2 = nd.prepare("SELECT song_count, duration, size, updated_at FROM playlist WHERE id = 'p2'").get()!
    assert.equal(p2.song_count, 2)
    assert.equal(p2.duration, 410)
    assert.equal(p2.size, 1002 + 1003)
    assert.match(String(p2.updated_at), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{9}\+00:00$/)
  })

  test('two removed copies with one keeper in the same playlist', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }, { id: 3, title: 'S', album: 'C', mb: 'r' }, { id: 9, title: 'X', album: 'X' }])
    playlist('p', [1, 9, 2])
    annotate(1, { plays: 1 })
    annotate(2, { plays: 2, rating: 5 })
    await delAlbums([101, 102])
    assert.deepEqual(rows('p'), ['1:mf3', '2:mf9'])
    assert.equal(ann(3)!.play_count, 3)
    assert.equal(ann(3)!.rating, 5)
  })

  test('several copies: asks, accepts a listed answer, re-asks a stale one, null deletes without carrying', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }, { id: 3, title: 'S', album: 'C', mb: 'r' }, { id: 4, title: 'T', album: 'A', mb: 't' }])
    annotate(1, { rating: 5 })
    const q = await asks(del([1], { mode: 'track' }))
    assert.deepEqual(q.needsKeeper[0].candidates.map(c => c.id).sort(), [2, 3])
    assert.equal(carryoverBody(q)!.code, 'carryover')
    assert.equal(inBeets(1), true)
    await asks(del([1], { mode: 'track', keepers: { 1: 4 } }))
    await del([1], { mode: 'track', keepers: { 1: 3 } })
    assert.equal(ann(3)!.rating, 5)
    assert.equal(ann(2), undefined)

    annotate(2, { rating: 2 })
    await del([2], { mode: 'track', keepers: { 2: null } })
    assert.equal(ann(3)!.rating, 5)
    assert.equal(inBeets(2), false)
  })

  test('explicit and clean copies are never picked for the user', async () => {
    setup([{ id: 1, title: 'S', album: 'A', isrc: 'US-AB1-2', explicit: '1' }, { id: 2, title: 'S', album: 'B', isrc: 'USAB12', explicit: '0' }])
    annotate(1, { plays: 3 })
    const q = await asks(del([1], { mode: 'track' }))
    assert.deepEqual(q.needsKeeper[0].candidates.map(c => [c.id, c.explicit]), [[2, '0']])
    await del([1], { mode: 'track', keepers: { 1: 2 } })
    assert.equal(ann(2)!.play_count, 3)
  })

  test('a name match with a different MusicBrainz recording is offered, not picked', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'live' }, { id: 2, title: 'S', album: 'B', mb: 'studio' }])
    annotate(1, { rating: 5 })
    const q = await asks(del([1], { mode: 'track' }))
    assert.deepEqual(q.needsKeeper[0].candidates.map(c => c.id), [2])
    await del([1], { mode: 'track', keepers: { 1: 2 } })
    assert.equal(ann(2)!.rating, 5)
  })

  test('claude-pass song group: the other copy is the keeper even when titles differ', async () => {
    setup([{ id: 1, title: 'Song (Remastered)', album: 'A', length: 100 }, { id: 2, title: 'Song', album: 'B', length: 300 }])
    annotate(1, { rating: 4 })
    await del([1], { mode: 'claude-song', pool: await items(2) })
    assert.equal(ann(2)!.rating, 4)
  })

  test('album delete: matched tracks without data need nothing; an unmatched bonus track with data is flagged', async () => {
    setup([
      { id: 1, title: 'One', album: 'Deluxe', album_id: 10, track: 1 }, { id: 2, title: 'Bonus', album: 'Deluxe', album_id: 10, track: 2 },
      { id: 3, title: 'One', album: 'Plain', album_id: 20, track: 1 },
    ])
    annotate(2, { plays: 9 })
    const q = await asks(delAlbums([10]))
    assert.deepEqual(q.unmatched.map(u => u.id), [2])
    assert.equal(q.needsKeeper.length, 0)
    assert.equal(inBeets(1), true)
    await delAlbums([10], { allowUnmatched: [2] })
    assert.equal(inBeets(2), false)
  })

  test('multi-album set: an album being deleted is never the keeper', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }, { id: 3, title: 'S', album: 'C', mb: 'r' }])
    annotate(1, { rating: 3 })
    annotate(2, { rating: 5 })
    await delAlbums([101, 102])
    assert.equal(ann(3)!.rating, 5)
  })

  test('if beets keeps a track, the batch is undone and carried over again only for what went', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'T', album: 'A', album_id: 101, mb: 't', track: 2 },
      { id: 3, title: 'S', album: 'B', mb: 'r' }, { id: 4, title: 'T', album: 'B', album_id: 103, mb: 't', track: 2 }])
    annotate(1, { plays: 1 })
    annotate(2, { plays: 2 })
    playlist('p', [1, 2])
    keepIds = new Set([2])
    await assert.rejects(delAlbums([101]), /1 of 2 tracks not deleted/)
    assert.equal(inBeets(1), false)
    assert.equal(inBeets(2), true)
    assert.equal(onDisk({ id: 2, title: 'T', album: 'A', track: 2 }), true)
    assert.equal(ann(3)!.play_count, 1)
    assert.equal(ann(4), undefined)
    assert.deepEqual(rows('p'), ['1:mf3', '2:mf2'])
  })

  test('two entries for one file: deleting one is refused in every mode; a half-done delete of both keeps it', async () => {
    const file = 'Adélé/19/03 Song.flac'
    const t1 = { id: 1, title: 'Song', album: '19', mb: 'r', file: file.normalize('NFC') }
    setup([t1, { id: 2, title: 'Song', album: '19 (Deluxe)', mb: 'r', file: 'placeholder.flac' }])
    // As beets has them: one relative, one absolute, and in different Unicode forms
    beets.prepare('UPDATE items SET path = ? WHERE id = 2').run(Buffer.from(path.join(lib(), file.normalize('NFD'))))
    annotate(1, { rating: 5 })
    const refused = (err: unknown) => err instanceof StaleError && err.status === 409 && /same file/.test(err.message)
    await assert.rejects(del([1], { mode: 'track' }), refused)
    await assert.rejects(del([2], { mode: 'track' }), refused)
    await assert.rejects(del([2], { mode: 'claude-song', pool: await items(1) }), refused)
    await assert.rejects(delAlbums([102]), refused)
    assert.equal(onDisk(t1), true)
    assert.equal(inBeets(1) && inBeets(2), true)

    const both: Removal = { mode: 'albums', albums: [await items(1, 2)], allowUnmatched: [1, 2] }
    keepIds = new Set([2])
    await assert.rejects(del([1, 2], both), /1 of 2 tracks not deleted/)
    assert.equal(onDisk(t1), true, 'the entry that stayed still has its file')
  })

  test('two entries for one file, both deleted: the file is quarantined', async () => {
    const t1 = { id: 1, title: 'Song', album: 'A', file: 'A/Song.flac' }
    setup([t1, { ...t1, id: 2, album: 'B' }])
    const r = await del([1, 2], { mode: 'albums', albums: [await items(1, 2)] })
    assert.deepEqual(r, { removed: 2, quarantined: 1 })
    assert.equal(onDisk(t1), false)
  })

  test('a failed write puts the database and files back, and nothing is quarantined', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r' }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([t1, t2])
    annotate(1, { rating: 5 })
    playlist('Mix', [1], { sync: true })
    writeM3u('Mix', [t1])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1 }])
    const m3uBefore = fs.readFileSync(m3uFile('Mix'), 'utf8')
    fs.mkdirSync(path.join(root, 'specs', '.Mix.json.beetjuice-tmp')) // the spec can't be replaced
    await assert.rejects(del([1], { mode: 'track' }), /EISDIR|illegal operation/)
    assert.equal(ann(2), undefined)
    assert.deepEqual(rows('Mix'), ['1:mf1'])
    assert.equal(fs.readFileSync(m3uFile('Mix'), 'utf8'), m3uBefore)
    assert.equal(inBeets(1), true)
    assert.equal(onDisk(t1), true)
    assert.equal(journals()[0].state, 'rolled back')
    assert.deepEqual(await unfinishedJournals(quarantine()), [])
  })

  test('Navidrome or the specs unavailable: every delete fails before anything changes', async () => {
    const t1 = { id: 1, title: 'S', album: 'A' }
    setup([t1])
    process.env.PLAYLIST_SPECS_PATH = path.join(root, 'nope')
    await assert.rejects(del([1], { mode: 'track' }), /ENOENT/)
    process.env.PLAYLIST_SPECS_PATH = path.join(root, 'specs')
    process.env.NAVIDROME_DB_PATH = path.join(root, 'navidrome', 'missing.db')
    await assert.rejects(del([1], { mode: 'track' }), /ENOENT/)
    assert.equal(inBeets(1), true)
    assert.equal(onDisk(t1), true)
  })

  test('no other copy anywhere: a track, an album and a loose single with plays go as today', async () => {
    setup([{ id: 1, title: 'Only', album: 'A' }, { id: 2, title: 'Alone', album: 'B', album_id: 50 }, { id: 3, title: 'Loose', album: 'L', album_id: null }])
    for (const id of [1, 2, 3]) annotate(id, { plays: 4 })
    await del([1], { mode: 'track' })
    await delAlbums([50])
    await delAlbums([-3])
    assert.equal(inBeets(1) || inBeets(2) || inBeets(3), false)
  })

  test('Duplicates page group: a copy whose tracks match nothing still flags its tracks with data', async () => {
    setup([{ id: 1, title: 'Renamed', album: 'X', album_id: 10 }, { id: 2, title: 'Different', album: 'X (2009)', album_id: 20 }])
    annotate(1, { rating: 4 })
    const q = await asks(delAlbums([10], { groupHasOthers: true }))
    assert.deepEqual(q.unmatched.map(u => u.id), [1])
  })

  test('POST /api/albums/delete: the Duplicates group flags tracks with data, answers as 409 carryover', async () => {
    setup([{ id: 1, title: 'Renamed', album: 'X', album_id: 10 }, { id: 2, title: 'Different', album: 'X (2009)', album_id: 20 }])
    annotate(1, { rating: 4 })
    const app = express().use(express.json()).use('/api/albums', albumRoutes)
    const srv = app.listen(0, '127.0.0.1')
    await new Promise(r => srv.once('listening', r))
    const post = (body: object) => fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/api/albums/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    try {
      const r = await post({ ids: [10], group: [10, 20] })
      assert.equal(r.status, 409)
      const body = await r.json()
      assert.equal(body.code, 'carryover')
      assert.deepEqual(body.unmatched.map((u: { id: number }) => u.id), [1])
      assert.equal(inBeets(1), true)
      assert.equal((await post({ ids: [10], group: [10, 20], allowUnmatched: [1] })).status, 200)
      assert.equal(inBeets(1), false)
    } finally {
      srv.close()
    }
  })

  test('claude-pass album: a different bonus track in the same disc/track slot is flagged, not matched', async () => {
    setup([
      { id: 1, title: 'One', album: 'A', album_id: 10, track: 1, length: 200 }, { id: 2, title: 'Bonus A', album: 'A', album_id: 10, track: 2 },
      { id: 3, title: 'One', album: 'A', album_id: 20, track: 1, length: 202, file: 'Artist/A [CD]/01 One.flac' },
      { id: 4, title: 'Bonus B', album: 'A', album_id: 20, track: 2, file: 'Artist/A [CD]/02 Bonus B.flac' },
    ])
    annotate(1, { plays: 1 })
    annotate(2, { plays: 1 })
    const q = await asks(del([1, 2], { mode: 'claude-album', pool: await items(3, 4) }))
    assert.deepEqual(q.unmatched.map(u => u.id), [2])
    await del([1, 2], { mode: 'claude-album', pool: await items(3, 4), allowUnmatched: [2] })
    assert.equal(ann(3)!.play_count, 1)
    assert.equal(ann(4), undefined)
  })

  test('.m3u and spec are rewritten with the same dedupe as the database', async () => {
    const t1 = { id: 1, title: 'Gone', album: 'A', mb: 'r', length: 180.7 }
    const t2 = { id: 2, title: 'Kept', artist: 'Bé', album: 'B', mb: 'r', length: 181.9, explicit: '1' }
    const t3 = { id: 3, title: 'Other', album: 'C', isrc: 'QZ1' }
    const t4 = { id: 4, title: 'Other', album: 'D', isrc: 'QZ1' }
    const t5 = { id: 5, title: 'Named', album: 'E' }
    setup([t1, t2, t3, t4, t5])
    playlist('Mix', [1, 3, 1, 5], { sync: true })
    writeM3u('Mix', [t1, t3, t1, t5])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1 }, { rec_key: 'isrc:QZ1' }, { rec_key: 'mb:r', item_id: 1 }, { rec_key: 'name:x|named||36' }])
    playlist('Has keeper', [4, 3], { sync: true })
    writeM3u('Has keeper', [t4, t3])
    writeSpec('Has keeper', [{ rec_key: 'isrc:QZ1', item_id: 4 }, { rec_key: 'isrc:QZ1', item_id: 3 }])
    await del([1, 3], { mode: 'track', keepers: { 3: 4 } })

    assert.deepEqual(rows('Mix'), ['1:mf2', '2:mf4', '3:mf5'])
    assert.equal(fs.readFileSync(m3uFile('Mix'), 'utf8'), [
      '#EXTM3U', '#PLAYLIST:Mix', '#EXTINF:181,Bé - Kept', '../Bé/B/01 Kept.flac',
      '#EXTINF:200,Artist - Other', '../Artist/D/01 Other.flac', '#EXTINF:200,Artist - Named', '../Artist/E/01 Named.flac', '',
    ].join('\n'))
    const mix = readSpec('Mix')
    assert.equal(mix.batch, 'b1', 'other fields kept')
    assert.deepEqual(mix.entries, [
      { rec_key: 'mb:r', item_id: 2, explicit: 1 }, { rec_key: 'isrc:QZ1' }, { rec_key: 'name:x|named||36' },
    ], 'the unpinned entry still has another copy of its recording, so the renderer resolves it as before')
    assert.deepEqual(rows('Has keeper'), ['1:mf4'])
    assert.equal(fs.readFileSync(m3uFile('Has keeper'), 'utf8').trim().split('\n').length, 4)
    assert.deepEqual(readSpec('Has keeper').entries, [{ rec_key: 'isrc:QZ1', item_id: 4 }])
    assert.equal(fs.readFileSync(specFile('Has keeper'), 'utf8'), JSON.stringify(readSpec('Has keeper'), null, 1))
  })

  test('a spec entry the keeper cannot take is refused before anything changes', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r' }, t2 = { id: 2, title: 'S', album: 'B' }
    setup([t1, t2])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1 }])
    await assert.rejects(del([1], { mode: 'track' }), /no MusicBrainz id or ISRC/)
    assert.equal(inBeets(1), true)
  })

  test('a synced playlist whose file lacks the track is refused', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r' }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([t1, t2])
    playlist('Mix', [1], { sync: true })
    writeM3u('Mix', [t2])
    await assert.rejects(del([1], { mode: 'track' }), /has no line for it/)
    assert.equal(inBeets(1), true)
  })

  test('a keeper Navidrome has not scanned is refused', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r', nd: false }])
    annotate(1, { plays: 1 })
    await assert.rejects(del([1], { mode: 'track' }), /isn't in Navidrome yet/)
  })

  test('carry-over off when NAVIDROME_DB_PATH is unset', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }])
    annotate(1, { plays: 1 })
    delete process.env.NAVIDROME_DB_PATH
    await del([1], { mode: 'track' })
    assert.equal(ann(2), undefined)
  })
  test('two queued deletes of the same track: the second is refused, plays are carried once', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }])
    annotate(1, { plays: 3 })
    const stale = await items(1) // looked up before either delete ran
    const run = () => quarantineItems(async () => ({ items: stale, removal: { mode: 'track' } }))
    const [a, b] = await Promise.allSettled([run(), run()])
    assert.equal(a.status, 'fulfilled')
    assert.equal(b.status, 'rejected')
    assert.ok((b as PromiseRejectedResult).reason instanceof StaleError)
    assert.equal(ann(2)!.play_count, 3)
  })

  test('journal: committed while beets is asked, done after; one per operation; an unfinished one blocks carry-over', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }, { id: 3, title: 'Solo', album: 'C' },
      { id: 4, title: 'T', album: 'D', mb: 't' }, { id: 5, title: 'T', album: 'E', mb: 't' }, { id: 6, title: 'Lone', album: 'F' }])
    annotate(1, { plays: 1 })
    annotate(4, { plays: 1 })
    let during = ''
    onDelete = () => { during = journals()[0]?.state }
    await del([1], { mode: 'track' })
    assert.equal(during, 'committed')
    assert.equal(journals()[0].state, 'done')
    onDelete = undefined
    await del([3], { mode: 'track' }) // same second, nothing to carry
    assert.equal(fs.readdirSync(quarantine()).filter(d => d.endsWith('-beetjuice')).length, 2, 'unique batch per operation')

    // a crash after Navidrome's commit leaves the journal committed
    const crashed = path.join(quarantine(), '20261225-000000-dead-beetjuice', 'carryover.json')
    fs.mkdirSync(path.dirname(crashed))
    fs.writeFileSync(crashed, JSON.stringify({ state: 'committed' }))
    assert.deepEqual(await unfinishedJournals(quarantine()), [crashed])
    await assert.rejects(del([4], { mode: 'track' }), /did not finish.*dead-beetjuice/)
    assert.equal(ann(5), undefined)
    assert.equal(inBeets(4), true)
    await assert.rejects(del([6], { mode: 'track' }), /did not finish/, 'even a delete with nothing to carry')
    assert.equal(inBeets(6), true)
  })

  test('partial failure takes back only its own changes and keeps a play recorded meanwhile', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'T', album: 'A', album_id: 101, mb: 't', track: 2 },
      { id: 3, title: 'S', album: 'B', mb: 'r' }, { id: 4, title: 'T', album: 'B', album_id: 103, mb: 't', track: 2 }])
    annotate(1, { plays: 1 })
    annotate(2, { plays: 2, rating: 5, played: '2026-03-01 00:00:00+00:00' })
    annotate(4, { plays: 10, rating: 3, played: '2026-02-01 00:00:00+00:00' })
    keepIds = new Set([2])
    onDelete = () => nd.prepare("UPDATE annotation SET play_count = play_count + 1, play_date = '2026-12-25 12:00:00+00:00' WHERE item_id = 'mf4'").run()
    await assert.rejects(delAlbums([101]), /1 of 2 tracks not deleted/)
    const a4 = ann(4)!
    assert.equal(a4.play_count, 11, '10 + 1 played meanwhile; the 2 carried over are taken back')
    assert.equal(a4.rating, 3)
    assert.equal(a4.play_date, '2026-12-25 12:00:00+00:00')
    assert.equal(ann(3)!.play_count, 1)
    assert.equal(journals()[0].state, 'done')
  })

  test('if a playlist changed meanwhile, the undo is refused and the journal stays unfinished', async () => {
    setup([{ id: 1, title: 'T', album: 'A', mb: 't' }, { id: 2, title: 'T', album: 'B', mb: 't' }, { id: 9, title: 'X', album: 'X' }])
    playlist('p', [1, 9])
    keepIds = new Set([1])
    onDelete = () => nd.prepare("INSERT INTO playlist_tracks (id, playlist_id, media_file_id) VALUES (3, 'p', 'mf9')").run()
    await assert.rejects(del([1], { mode: 'track' }), /could not be taken back.*changed since the carry-over/)
    assert.equal(journals()[0].state, 'committed')
    assert.match(journals()[0].error, /changed since/)
    assert.equal(inBeets(1), true)
    assert.deepEqual(rows('p'), ['1:mf2', '2:mf9', '3:mf9'], 'left as it is for the owner to check')
  })

  test('a track only in playlist files (not yet in Navidrome) is still found and rewritten', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r', nd: false }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([t1, t2])
    playlist('Mix', [], { sync: true })
    writeM3u('Mix', [t1])
    writeM3u('Not imported', [t1])
    await del([1], { mode: 'track' })
    for (const name of ['Mix', 'Not imported']) {
      assert.match(fs.readFileSync(m3uFile(name), 'utf8'), /\n\.\.\/Artist\/B\/01 S\.flac\n/)
      assert.doesNotMatch(fs.readFileSync(m3uFile(name), 'utf8'), /Artist\/A\//)
    }
  })

  test('a chosen keeper that has gone asks again, even for a single-track delete', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }])
    annotate(1, { rating: 4 })
    await del([2], { mode: 'track' }) // the copy the user chose goes first
    const q = await asks(del([1], { mode: 'track', keepers: { 1: 2 } }))
    assert.deepEqual(q.unmatched.map(u => u.id), [1])
    assert.equal(inBeets(1), true)
    await del([1], { mode: 'track', keepers: { 1: 2 }, allowUnmatched: [1] })
    assert.equal(inBeets(1), false)
  })

  test('allowUnmatched covers only the tracks it lists', async () => {
    setup([{ id: 1, title: 'One', album: 'Deluxe', album_id: 10 }, { id: 2, title: 'Bonus', album: 'Deluxe', album_id: 10, track: 2 },
      { id: 3, title: 'Bonus Two', album: 'Deluxe', album_id: 10, track: 3 }, { id: 4, title: 'One', album: 'Plain', album_id: 20 }])
    annotate(2, { plays: 1 })
    annotate(3, { plays: 1 })
    const q = await asks(delAlbums([10], { allowUnmatched: [2] }))
    assert.deepEqual(q.unmatched.map(u => u.id), [3])
  })

  test('an unrendered name: entry that may mean an untagged removed track is refused; one that provably can\'t is not', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', length: 200 }, t2 = { id: 2, title: 'S', album: 'B', length: 201, mb: 'k' }
    setup([t1, t2])
    annotate(1, { plays: 1 })
    writeSpec('Mix', [{ rec_key: 'name:artist|s||40' }]) // no .m3u rendered yet
    await assert.rejects(del([1], { mode: 'track' }), /name:/)
    assert.equal(inBeets(1), true)
    writeSpec('Mix', [{ rec_key: 'name:artist|s||50' }]) // a 250 s recording: not this one
    await del([1], { mode: 'track' })
    assert.equal(inBeets(1), false)
  })

  test('a pinned explicit entry and an unpinned clean entry of one recording are resolved separately', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r', explicit: '1' }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r', explicit: '1' }
    const t3 = { id: 3, title: 'S', album: 'C', mb: 'r', explicit: '0' }
    setup([t1, t2, t3])
    writeM3u('Mix', [t1, t3])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1, explicit: 1 }, { rec_key: 'mb:r', explicit: 0 }])
    await del([1], { mode: 'track', keepers: { 1: 2 } })
    assert.deepEqual(readSpec('Mix').entries, [{ rec_key: 'mb:r', item_id: 2, explicit: 1 }, { rec_key: 'mb:r', explicit: 0 }])
    assert.match(fs.readFileSync(m3uFile('Mix'), 'utf8'), /B\/01 S\.flac\n.*\n\.\.\/Artist\/C\/01 S\.flac/)
  })

  test('a database beetjuice cannot write is refused, naming the chgrp fix', async () => {
    const t1 = { id: 1, title: 'S', album: 'A' }
    setup([t1])
    fs.chmodSync(process.env.NAVIDROME_DB_PATH!, 0o444)
    try {
      await assert.rejects(checkCarry(), /not writable.*chgrp 100 navidrome\.db/)
      await assert.rejects(del([1], { mode: 'track' }), /chgrp 100/)
      assert.equal(inBeets(1), true)
    } finally {
      fs.chmodSync(process.env.NAVIDROME_DB_PATH!, 0o644)
    }
  })

  test('claude pass: a reused beets id needs a stable identity, not just the length', () => {
    const item = { id: 5, title: 'New song', length: 200, mb_trackid: '', path: 'A/x.flac' } as Item
    assert.equal(sameTrack(item, { id: 5, title: 'Old song', length: 200 }), false)
    assert.equal(sameTrack(item, { id: 5, title: 'New song', length: 200.2 }), true)
    assert.equal(sameTrack(item, { id: 5, title: 'New song', length: 200, path: 'B/x.flac' }), false)
    assert.equal(sameTrack({ ...item, mb_trackid: 'm1' }, { id: 5, title: 'Renamed', length: 1, mb_trackid: 'm1' }), true)
    assert.equal(sameTrack({ ...item, mb_trackid: 'm2' }, { id: 5, title: 'New song', length: 200, mb_trackid: 'm1' }), false)
  })
  test('a failed COMMIT puts the playlist files back and the journal says rolled back', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r' }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([t1, t2])
    annotate(1, { rating: 5 })
    writeM3u('Mix', [t1])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1 }])
    const before = [fs.readFileSync(m3uFile('Mix'), 'utf8'), fs.readFileSync(specFile('Mix'), 'utf8')]
    const exec = DatabaseSync.prototype.exec
    let armed = true
    const m = mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, q: string) {
      if (q === 'COMMIT' && armed) { armed = false; throw new Error('disk I/O error') }
      return exec.call(this, q)
    })
    try {
      await assert.rejects(del([1], { mode: 'track' }), /disk I\/O error/)
    } finally {
      m.mock.restore()
    }
    assert.deepEqual([fs.readFileSync(m3uFile('Mix'), 'utf8'), fs.readFileSync(specFile('Mix'), 'utf8')], before)
    assert.equal(ann(2), undefined)
    assert.equal(inBeets(1), true)
    assert.equal(journals()[0].state, 'rolled back')
  })

  test('a failed COMMIT whose files can\'t be put back leaves the journal unfinished', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r' }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([t1, t2])
    annotate(1, { rating: 5 })
    writeM3u('Mix', [t1])
    const exec = DatabaseSync.prototype.exec
    let armed = true
    const m = mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, q: string) {
      if (q === 'COMMIT' && armed) {
        armed = false
        fs.appendFileSync(m3uFile('Mix'), '#a render landed meanwhile\n')
        throw new Error('disk I/O error')
      }
      return exec.call(this, q)
    })
    try {
      await assert.rejects(del([1], { mode: 'track' }), /disk I\/O error/)
    } finally {
      m.mock.restore()
    }
    assert.match(fs.readFileSync(m3uFile('Mix'), 'utf8'), /a render landed meanwhile/, 'the newer file is not overwritten')
    assert.equal(journals()[0].state, 'pending')
    await assert.rejects(del([1], { mode: 'track' }), /did not finish/)
  })

  test('undo treats rating and rated_at as one: a rating saved again meanwhile stays', async () => {
    setup([{ id: 1, title: 'T', album: 'A', mb: 't' }, { id: 2, title: 'T', album: 'B', mb: 't' }])
    annotate(1, { rating: 5, rated_at: '2026-01-01' })
    annotate(2, { rating: 3, rated_at: '2025-01-01' })
    keepIds = new Set([1])
    onDelete = () => nd.prepare("UPDATE annotation SET rating = 5, rated_at = '2026-12-25' WHERE item_id = 'mf2'").run()
    await assert.rejects(del([1], { mode: 'track' }), /not deleted/)
    assert.equal(ann(2)!.rating, 5)
    assert.equal(ann(2)!.rated_at, '2026-12-25')
  })

  /** Runs `then` just before beetjuice takes Navidrome's write lock for the carry-over (after pre-flight). */
  async function beforeLock<T>(then: () => void, run: () => Promise<T>): Promise<T> {
    const exec = DatabaseSync.prototype.exec
    let n = 0
    const m = mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, q: string) {
      if (q === 'BEGIN IMMEDIATE' && this !== nd && ++n === 2) then() // the first is checkCarry's test lock
      return exec.call(this, q)
    })
    try {
      return await run()
    } finally {
      m.mock.restore()
    }
  }

  test('a first play arriving after pre-flight is carried over', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }])
    await beforeLock(() => annotate(1, { plays: 1 }), () => del([1], { mode: 'track' }))
    assert.equal(ann(2)?.play_count, 1)
  })

  test('a first play arriving after pre-flight that needs a decision aborts with nothing changed', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }, { id: 3, title: 'S', album: 'C', mb: 'r' }])
    const q = await asks(beforeLock(() => annotate(1, { plays: 1 }), () => del([1], { mode: 'track' })))
    assert.equal(q.needsKeeper.length, 1)
    assert.equal(inBeets(1), true)
    assert.equal(ann(2), undefined)
  })

  test('a keeper whose file is gone from disk is refused', async () => {
    const t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, t2])
    annotate(1, { plays: 1 })
    fs.rmSync(path.join(lib(), rel(t2)))
    await assert.rejects(del([1], { mode: 'track' }), /not on disk/)
    assert.equal(inBeets(1), true)
  })

  test('a render landing after the first file is replaced is not overwritten; everything rolls back', async () => {
    const t1 = { id: 1, title: 'S', album: 'A', mb: 'r' }, t2 = { id: 2, title: 'S', album: 'B', mb: 'r' }
    setup([t1, t2])
    annotate(1, { rating: 5 })
    writeM3u('Mix', [t1])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1 }])
    const m3uBefore = fs.readFileSync(m3uFile('Mix'), 'utf8')
    const rename = fsp.rename
    const m = mock.method(fsp, 'rename', async (a: string, b: string) => {
      await rename(a, b)
      if (b === m3uFile('Mix') && !fs.readFileSync(specFile('Mix'), 'utf8').includes('"render"')) {
        writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1, render: 'new' }])
      }
    })
    try {
      await assert.rejects(del([1], { mode: 'track' }), /changed/)
    } finally {
      m.mock.restore()
    }
    assert.equal(readSpec('Mix').entries[0].render, 'new')
    assert.equal(fs.readFileSync(m3uFile('Mix'), 'utf8'), m3uBefore)
    assert.equal(ann(2), undefined)
    assert.equal(inBeets(1), true)
  })

  test('claude pass: deleting needs a saved path or MusicBrainz id; the one-time script adds them', async () => {
    setup([{ id: 1, title: 'S', album: 'A' }, { id: 2, title: 'S', album: 'B' }, { id: 3, title: 'Other', album: 'C' }])
    const pass = path.join(root, 'claude-pass.json')
    const group = (items: object[][]) => ({ at: '2026-12-01', groups: [{ id: 'g1', kind: 'song', confidence: 'sure', reason: 'r',
      copies: [{ keep: true, items: items[0] }, { keep: false, items: items[1] }] }] })
    fs.writeFileSync(pass, JSON.stringify(group([[{ id: 2, title: 'S', length: 200 }], [{ id: 1, title: 'S', length: 200 }, { id: 3, title: 'Gone', length: 9 }]])))
    process.env.CLAUDE_PASS_PATH = pass
    const app = express().use(express.json()).use('/api/claude-pass', claudeRoutes)
    const srv = app.listen(0, '127.0.0.1')
    await new Promise(r => srv.once('listening', r))
    const post = () => fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/api/claude-pass/g1/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ copies: [1] }),
    })
    try {
      const r = await post()
      assert.equal(r.status, 409)
      assert.match((await r.json()).error, /claude-pass-add-ids/)
      assert.equal(inBeets(1), true)

      const script = new URL('../../scripts/claude-pass-add-ids.mjs', import.meta.url).pathname
      execFileSync(process.execPath, [script, pass, process.env.BEETS_DB_PATH!], { stdio: 'pipe' })
      const saved = JSON.parse(fs.readFileSync(pass, 'utf8')).groups[0].copies
      assert.equal(saved[0].items[0].path, 'Artist/B/01 S.flac')
      assert.equal(saved[1].items.length, 2, 'never drops items')
      assert.equal(saved[1].items[1].path, undefined, 'title differs: left alone')
      assert.equal(fs.readdirSync(root).filter(f => f.startsWith('claude-pass.json.bak-')).length, 1)
      assert.equal((await post()).status, 200)
      assert.equal(inBeets(1), false)
    } finally {
      srv.close()
      delete process.env.CLAUDE_PASS_PATH
    }
  })
  test('a stale pin (reused id, other recording or other version) is not retargeted', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'new', explicit: '1' }, { id: 2, title: 'S', album: 'B', mb: 'new', explicit: '1' }])
    annotate(1, { plays: 1 })
    writeSpec('Old', [{ rec_key: 'mb:old', item_id: 1 }])
    writeSpec('Clean', [{ rec_key: 'mb:new', item_id: 1, explicit: 0 }])
    const before = [fs.readFileSync(specFile('Old'), 'utf8'), fs.readFileSync(specFile('Clean'), 'utf8')]
    await del([1], { mode: 'track' })
    assert.deepEqual([fs.readFileSync(specFile('Old'), 'utf8'), fs.readFileSync(specFile('Clean'), 'utf8')], before)
    assert.equal(ann(2)!.play_count, 1)
  })

  test('a pin saved with "explicit": null matches either version, as the renderer reads it', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }])
    writeSpec('Null', [{ rec_key: 'mb:r', item_id: 1, explicit: null }])
    await del([1], { mode: 'track' })
    assert.equal(readSpec('Null').entries[0].item_id, 2)
  })

  test('a pin that can\'t be checked (name-based key) is refused', async () => {
    setup([{ id: 1, title: 'S', album: 'A' }, { id: 2, title: 'S', album: 'B', mb: 'k' }])
    writeSpec('Mix', [{ rec_key: 'name:artist|s||40', item_id: 1 }])
    await assert.rejects(del([1], { mode: 'track' }), /can't be checked/)
    assert.equal(inBeets(1), true)
  })

  test('a keeper the renderer would not accept as a pin (multichannel) is refused', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r', channels: 6 }])
    writeSpec('Mix', [{ rec_key: 'mb:r', item_id: 1 }])
    await assert.rejects(del([1], { mode: 'track' }), /multichannel/)
    assert.equal(inBeets(1), true)
  })

  test('an unreadable journal blocks deletes', async () => {
    setup([{ id: 1, title: 'Lone', album: 'A' }])
    const bad = path.join(quarantine(), '20261225-000000-beef-beetjuice', 'carryover.json')
    fs.mkdirSync(path.dirname(bad), { recursive: true })
    fs.writeFileSync(bad, '{"state":"done"}')
    fs.chmodSync(bad, 0o000)
    try {
      assert.deepEqual(await unfinishedJournals(quarantine()), [bad])
      await assert.rejects(del([1], { mode: 'track' }), /did not finish/)
    } finally {
      fs.chmodSync(bad, 0o644)
    }
    assert.equal(inBeets(1), true)
  })

  test('music-apply\'s lock: a delete waits briefly, then refuses; while it runs, music-apply can\'t start', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'r' }, { id: 2, title: 'S', album: 'B', mb: 'r' }])
    annotate(1, { plays: 1 })
    const lock = process.env.MUSIC_APPLY_LOCK!
    const holder = spawn('flock', [lock, 'cat']) // holds the lock until its stdin closes, like music-apply's run
    try {
      while (spawnSync('flock', ['-n', lock, 'true']).status === 0) await new Promise(r => setTimeout(r, 20))
      await assert.rejects(del([1], { mode: 'track' }), /music-apply is running/)
      assert.equal(inBeets(1), true)
    } finally {
      holder.stdin.end()
      await new Promise(r => holder.once('exit', r))
    }
    let during: number | null = null
    onDelete = () => { during = spawnSync('flock', ['-n', lock, 'true']).status }
    await del([1], { mode: 'track' })
    assert.equal(during, 1, 'beetjuice held the lock while it deleted')
    assert.equal(spawnSync('flock', ['-n', lock, 'true']).status, 0, 'and let go after')
  })

  test('claude-pass-add-ids never overwrites a saved path or MusicBrainz id', async () => {
    setup([{ id: 1, title: 'S', album: 'A', mb: 'now' }])
    const pass = path.join(root, 'claude-pass.json')
    fs.writeFileSync(pass, JSON.stringify({ at: 'x', groups: [{ id: 'g', copies: [{ items: [{ id: 1, title: 'S', length: 200, path: 'then/S.flac', mb_trackid: 'then' }] }] }] }))
    const script = new URL('../../scripts/claude-pass-add-ids.mjs', import.meta.url).pathname
    execFileSync(process.execPath, [script, pass, process.env.BEETS_DB_PATH!], { stdio: 'pipe' })
    const item = JSON.parse(fs.readFileSync(pass, 'utf8')).groups[0].copies[0].items[0]
    assert.equal(item.path, 'then/S.flac')
    assert.equal(item.mb_trackid, 'then')
  })
})

/** Runs `during` while something else holds music-apply's lock. */
async function locked<R>(during: () => Promise<R>): Promise<R> {
  const lock = process.env.MUSIC_APPLY_LOCK!
  const holder = spawn('flock', [lock, 'cat'])
  try {
    while (spawnSync('flock', ['-n', lock, 'true']).status === 0) await new Promise(r => setTimeout(r, 20))
    return await during()
  } finally {
    holder.stdin.end()
    await new Promise(r => holder.once('exit', r))
  }
}

describe('delete queue', () => {
  beforeEach(() => { nd?.isOpen && nd.close(); beets?.isOpen && beets.close() })

  const ask = (id: number, extra: Partial<Removal> = {}) => deleteOrQueue(async () => ({ items: await items(id), removal: { mode: 'track', ...extra } }))
  const states = () => readJobs().map(j => j.state)
  const visible = async () => (await visibleLibrary()).items.map(i => i.id).sort()
  const same = (...ids: number[]): T[] => ids.map(id => ({ id, title: 'S', album: `A${id}`, mb: 'r' }))

  test('waits while music-apply runs, changes nothing meanwhile, then deletes and carries over once', async () => {
    const [t1, t2] = same(1, 2)
    setup([t1, t2])
    annotate(1, { plays: 3, rating: 5 })
    playlist('Mix', [1], { sync: true })
    writeM3u('Mix', [t1])
    const m3u = fs.readFileSync(m3uFile('Mix'), 'utf8')
    await locked(async () => {
      assert.deepEqual(await ask(1), { removed: 0, quarantined: 0, queued: 1 })
      await drain()
      assert.deepEqual(states(), ['waiting'])
      assert.equal(inBeets(1) && onDisk(t1), true)
      assert.equal(ann(2), undefined)
      assert.equal(fs.readFileSync(m3uFile('Mix'), 'utf8'), m3u)
      assert.equal(fs.readFileSync(path.join(quarantine(), 'deleted.jsonl'), 'utf8'), '')
      assert.deepEqual(await visible(), [2])
      await assert.rejects(ask(1), /already waiting/)
    })
    await drain()
    await drain()
    assert.deepEqual(readJobs(), [])
    assert.equal(inBeets(1) || onDisk(t1), false)
    assert.equal(ann(2)!.play_count, 3)
    assert.equal(ann(2)!.rating, 5)
    assert.deepEqual(rows('Mix'), ['1:mf2'])
  })

  test('keeps the order: a new delete queues behind waiting ones, and ratings follow A to B to C', async () => {
    setup(same(1, 2, 3))
    annotate(1, { plays: 3, rating: 5 })
    await locked(() => ask(1, { keepers: { 1: 2 } }))
    assert.equal((await ask(2)).queued, 1, 'the lock is free, but an older delete waits')
    await drain()
    assert.deepEqual(readJobs(), [])
    assert.equal(inBeets(1) || inBeets(2), false)
    assert.equal(ann(3)!.play_count, 3)
    assert.equal(ann(3)!.rating, 5)
  })

  test('a track that waits is not offered as the copy that stays', async () => {
    setup(same(1, 2, 3))
    annotate(1, { rating: 5 })
    await locked(async () => {
      await ask(2)
      const q = asks(ask(1, { keepers: { 1: 2 } }))
      assert.deepEqual((await q).needsKeeper[0].candidates.map(c => c.id), [3])
    })
  })

  test('questions are asked at once, and the answer is queued with the delete', async () => {
    setup(same(1, 2, 3))
    annotate(1, { rating: 5 })
    await locked(async () => {
      assert.equal((await asks(ask(1))).needsKeeper.length, 1)
      assert.deepEqual(readJobs(), [])
      assert.equal((await ask(1, { keepers: { 1: 3 } })).queued, 1)
    })
    await drain()
    assert.equal(ann(3)!.rating, 5)
    assert.equal(ann(2), undefined)
  })

  test('a question that comes up while waiting stops the job; answering it finishes the delete', async () => {
    setup(same(1, 2, 3))
    await locked(() => ask(1))
    annotate(1, { rating: 4 }) // rated meanwhile
    await drain()
    assert.deepEqual(states(), ['question'])
    assert.equal(readJobs()[0].conflict!.needsKeeper[0].item.id, 1)
    assert.deepEqual(await visible(), [1, 2, 3])
    await retryJob(readJobs()[0].id, { keepers: { 1: 2 } })
    await drain()
    assert.deepEqual(readJobs(), [])
    assert.equal(ann(2)!.rating, 4)
  })

  test('cancel puts the track back; it waits its turn, so a finished delete answers 404', async () => {
    setup(same(1, 2, 3))
    await locked(async () => { await ask(1); await ask(2) })
    const [a, b] = readJobs()
    await cancelJob(a.id)
    assert.deepEqual(await visible(), [1, 3])
    const running = drain()
    onDelete = () => { assert.equal(readJobs().length, 1, 'the job stays in the file until it is done') }
    await assert.rejects(cancelJob(b.id).then(() => { throw new Error('cancelled') }), (e: StaleError) => e.status === 404)
    await running
    assert.equal(inBeets(1), true)
    assert.equal(inBeets(2), false)
  })

  test('a changed track or a reused id is never deleted', async () => {
    setup(same(1, 2, 3))
    await locked(async () => { await ask(1); await ask(2) })
    beets.exec("UPDATE items SET mb_trackid = 'other' WHERE id = 1")
    beets.exec("UPDATE items SET path = 'moved.flac' WHERE id = 2")
    await drain()
    assert.deepEqual(states(), ['failed', 'failed'])
    assert.match(readJobs()[0].error!, /changed while waiting/)
    assert.equal(inBeets(1) && inBeets(2), true)
  })

  test('a chosen copy that changed is not used: it asks again, and the new answer sticks', async () => {
    setup(same(1, 2, 3))
    annotate(1, { rating: 5 })
    await locked(() => ask(1, { keepers: { 1: 2 } }))
    beets.exec("UPDATE items SET path = 'moved.flac' WHERE id = 2")
    beets.exec('DELETE FROM items WHERE id = 3')
    await drain()
    assert.deepEqual(states(), ['question'], 'even with one candidate left')
    assert.equal(inBeets(1), true)
    await retryJob(readJobs()[0].id, { keepers: { 1: null } })
    await drain()
    assert.deepEqual(readJobs(), [])
    assert.equal(inBeets(1), false)
  })

  test('claude pass: if the copy that was to stay is gone, the last one is not deleted', async () => {
    setup(same(1, 2))
    await locked(async () => ask(1, { mode: 'claude-song', pool: await items(2) }))
    beets.exec("UPDATE items SET mb_trackid = 'reused' WHERE id = 2")
    await drain()
    assert.deepEqual(states(), ['failed'])
    assert.match(readJobs()[0].error!, /delete the last one/)
    assert.equal(inBeets(1), true)
  })

  test('after a restart: a delete that had finished is dropped, the rest runs', async () => {
    setup(same(1, 2, 3))
    await locked(async () => { await ask(1); await ask(2) })
    beets.exec('DELETE FROM items WHERE id = 1') // stopped between the delete and the queue file
    await drain()
    assert.deepEqual(readJobs(), [])
    assert.equal(inBeets(2), false)
  })

  test('tracks are looked up under the lock, so music-apply can\'t change them in between', async () => {
    setup(same(1, 2))
    let held: number | null = null
    await deleteOrQueue(async () => {
      held = spawnSync('flock', ['-n', process.env.MUSIC_APPLY_LOCK!, 'true']).status
      return { items: await items(1), removal: { mode: 'track' } }
    })
    assert.equal(held, 1)
    assert.equal(inBeets(1), false)
  })

  test('a failed job does not hold up the next one, and can be tried again', async () => {
    setup(same(1, 2, 3))
    await locked(async () => { await ask(1); await ask(2) })
    keepIds = new Set([1])
    await drain()
    assert.deepEqual(states(), ['failed'])
    assert.equal(inBeets(2), false)
    assert.deepEqual(await visible(), [1, 3])
    keepIds = new Set()
    await retryJob(readJobs()[0].id, {})
    await drain()
    assert.equal(inBeets(1), false)
  })

  test('a damaged queue file refuses deletes and is left alone', async () => {
    setup(same(1, 2))
    fs.mkdirSync(quarantine(), { recursive: true })
    fs.writeFileSync(queueFile(), '[{"id":')
    await assert.rejects(ask(1), /queue .* is damaged/)
    await assert.rejects(drain(), /is damaged/)
    assert.equal(inBeets(1), true)
    assert.equal(fs.readFileSync(queueFile(), 'utf8'), '[{"id":')
  })

  test('refusals come back at once while music-apply runs', async () => {
    const t = { id: 1, title: 'S', album: 'A', file: 'A/S.flac' }
    setup([t, { ...t, id: 2, album: 'B' }, { id: 3, title: 'T', album: 'C' }])
    await locked(async () => {
      await assert.rejects(ask(1), /same file/)
      const dir = path.join(quarantine(), 'old')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'carryover.json'), '{"state":"committed"}')
      await assert.rejects(ask(3), /did not finish/)
    })
    assert.deepEqual(readJobs(), [])
  })

  test('routes: 202 while waiting; hidden everywhere; listed, cancelled and answered through /api/queue', async () => {
    setup([{ id: 1, title: 'S', album: 'X', album_id: 10, mb: 'r' }, { id: 2, title: 'S', album: 'X', album_id: 20, mb: 'r', artist: 'Artist', file: 'X2/S.flac' },
      { id: 3, title: 'T', album: 'Something else', album_id: 30, track: 1 }, { id: 4, title: 'U', album: 'Something else', album_id: 30, track: 2 }])
    const pass = path.join(root, 'claude-pass.json')
    const copy = (id: number, keep: boolean, file: string) => ({ keep, items: [{ id, title: 'S', length: 200, mb_trackid: 'r', path: file }] })
    fs.writeFileSync(pass, JSON.stringify({ at: 'x', groups: [{ id: 'g', kind: 'song', confidence: 'sure', reason: '', copies: [copy(1, true, rel({ id: 1, title: 'S', album: 'X' })), copy(2, false, 'X2/S.flac')] }] }))
    process.env.CLAUDE_PASS_PATH = pass
    const app = express().use(express.json()).use('/albums', albumRoutes).use('/items', itemRoutes).use('/duplicates', duplicateRoutes)
      .use('/stats', statsRoutes).use('/claude-pass', claudeRoutes).use('/queue', queueRoutes)
    const srv = app.listen(0, '127.0.0.1')
    await new Promise(r => srv.once('listening', r))
    const call = async (method: string, url: string, body?: object) => {
      const r = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
      return { status: r.status, body: await r.json() as any }
    }
    try {
      assert.equal((await call('GET', '/duplicates')).body.length, 1)
      assert.equal((await call('GET', '/claude-pass')).body.groups.length, 1)
      await locked(async () => {
        const r = await call('POST', '/claude-pass/g/delete', { copies: [1] })
        assert.equal(r.status, 202)
        assert.equal(r.body.queued, 1)
        assert.equal((await call('DELETE', '/items/3', {})).status, 202)
      })
      assert.deepEqual((await call('GET', '/albums')).body.map((a: any) => [a.id, a.trackCount]), [[10, 1], [30, 1]])
      assert.equal((await call('GET', '/albums/20')).status, 404)
      assert.deepEqual((await call('GET', '/albums/30/items')).body.map((i: any) => i.id), [4])
      assert.equal((await call('GET', '/duplicates')).body.length, 0)
      assert.equal((await call('GET', '/claude-pass')).body.groups.length, 0)
      assert.equal((await call('GET', '/stats')).body.items, 2)
      const jobs = (await call('GET', '/queue')).body
      assert.deepEqual(jobs.map((j: any) => [j.state, j.tracks]), [['waiting', 1], ['waiting', 1]])
      assert.equal((await call('DELETE', `/queue/${jobs[1].id}`)).status, 200)
      assert.equal((await call('DELETE', `/queue/${jobs[1].id}`)).status, 404)
      annotate(2, { rating: 3 })
      beets.exec("INSERT INTO item_attributes (entity_id, key, value) VALUES (1, 'explicit', '0'), (2, 'explicit', '1')")
      await drain()
      const [asked] = (await call('GET', '/queue')).body
      assert.equal(asked.state, 'question')
      assert.equal(asked.conflict.code, 'carryover')
      assert.equal((await call('POST', `/queue/${asked.id}/retry`, { keepers: { 2: 1 } })).status, 200)
      await drain()
      assert.equal(ann(1)!.rating, 3)
      assert.deepEqual((await call('GET', '/queue')).body, [])
      assert.equal(inBeets(3), true)
    } finally {
      delete process.env.CLAUDE_PASS_PATH
      srv.close()
    }
  })
})
