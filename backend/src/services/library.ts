import { stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { enrichAlbum } from '../lib/duplicates.js'
import { fileKey } from '../lib/files.js'
import type { Album, AlbumSummary, Item } from '../types/beets.js'

/**
 * Reads the beets database directly (read-only). The web plugin's /item/ list carries every lyric and
 * fingerprint (~200 MB for 22k tracks) and its /album/ list fails on albums with no cover file, so the
 * plugin is only used for writes.
 */
export interface Library {
  /** Real beets albums. */
  albums: AlbumSummary[]
  /** Tracks imported on their own, grouped by artist + album. Ids are negative: beets has no album row for them. */
  singles: AlbumSummary[]
  items: Item[]
  byAlbum: Map<number, Item[]>
}

export const dbPath = () => process.env.BEETS_DB_PATH || '/beets/library.db'

const ITEM_COLUMNS = `id, title, artist, albumartist, album, album_id, track, disc, year, genres, format, bitrate,
  samplerate, bitdepth, length, cast(path as text) as path, mb_trackid, mb_albumid, isrc, label, albumtype, media, disctotal, channels`

let cached: { stamp: string; library: Library } | undefined
/** The album rows a library was built from, to build it again with fewer tracks. */
const rowsOf = new WeakMap<Library, AlbumRow[]>()

type AlbumRow = Record<string, unknown>

/** Same object until the database file changes, so callers can key derived data on it. */
export async function getLibrary(): Promise<Library> {
  const s = await stat(dbPath())
  const stamp = `${s.ino}:${s.mtimeMs}:${s.size}`
  if (cached?.stamp !== stamp) cached = { stamp, library: read() }
  return cached.library
}

/** Read the database again next time: two writes can share a timestamp and leave the size as it was. */
export function invalidateLibrary(): void {
  cached = undefined
}

/** The same library without these tracks; albums left with no track go too. */
export async function libraryWithout(hidden: Set<number>): Promise<Library> {
  const full = await getLibrary()
  if (hidden.size === 0) return full
  const view = build(full.items.filter(i => !hidden.has(i.id)), rowsOf.get(full)!)
  view.albums = view.albums.filter(a => view.byAlbum.has(a.id) || !full.byAlbum.has(a.id))
  return view
}

function open(): DatabaseSync {
  const db = new DatabaseSync(dbPath(), { readOnly: true })
  db.exec('PRAGMA busy_timeout = 10000')
  return db
}

function read(): Library {
  const db = open()
  try {
    const items = db.prepare(`SELECT ${ITEM_COLUMNS} FROM items ORDER BY disc, track, id`).all().map(toItem)
    const rows = db.prepare(
      'SELECT id, album, albumartist, year, genres, mb_albumid, label, albumtype, disctotal FROM albums'
    ).all()
    const library = build(items, rows)
    rowsOf.set(library, rows)
    return library
  } finally {
    db.close()
  }
}

function build(items: Item[], rows: AlbumRow[]): Library {
  const byAlbum = new Map<number, Item[]>()
  const loose = new Map<string, Item[]>()
  for (const item of items) {
    const add = <K>(map: Map<K, Item[]>, key: K) => {
      const list = map.get(key)
      if (list) list.push(item)
      else map.set(key, [item])
    }
    if (item.album_id != null) add(byAlbum, item.album_id)
    else add(loose, `${item.albumartist || item.artist}\0${item.album || item.title}`)
  }

  const albums = rows.map(r => {
    const album = { ...r, genre: genre(r.genres) } as unknown as Album
    return enrichAlbum(album, byAlbum.get(album.id) ?? [])
  })

  const singles: AlbumSummary[] = []
  for (const group of loose.values()) {
    const first = group[0]
    const id = -Math.min(...group.map(i => i.id))
    byAlbum.set(id, group)
    singles.push(enrichAlbum({
      id,
      album: first.album || first.title,
      albumartist: first.albumartist || first.artist,
      year: first.year,
      genre: first.genre,
      mb_albumid: first.mb_albumid,
      label: first.label,
      albumtype: first.albumtype,
    }, group))
  }
  return { albums, singles, items, byAlbum }
}

/** Which of these item ids are still in the database right now (no cache). */
export function existingIds(ids: number[]): Set<number> {
  const db = open()
  try {
    const find = db.prepare('SELECT id FROM items WHERE id = ?')
    return new Set(ids.filter(id => find.get(id)))
  } finally {
    db.close()
  }
}

/** Current paths of these item ids, read now (no cache); missing ids are left out. */
export function beetsPaths(ids: number[]): Map<number, string> {
  const db = open()
  try {
    const find = db.prepare('SELECT cast(path as text) AS path FROM items WHERE id = ?')
    const out = new Map<number, string>()
    for (const id of ids) {
      const row = find.get(id)
      if (row) out.set(id, String(row.path))
    }
    return out
  } finally {
    db.close()
  }
}

export interface SharedFile { item: Item; other: { id: number; title: string; album: string } }

/** Items whose file another library entry, not in `items`, also points at. Read now (no cache). */
export function itemsSharingFiles(items: Item[]): SharedFile[] {
  const byFile = new Map(items.map(i => [fileKey(i.path), i]))
  const ids = new Set(items.map(i => i.id))
  const db = open()
  try {
    return db.prepare('SELECT id, title, album, cast(path as text) AS path FROM items').all().flatMap(r => {
      const item = ids.has(Number(r.id)) ? undefined : byFile.get(fileKey(String(r.path)))
      return item ? [{ item, other: { id: Number(r.id), title: String(r.title), album: String(r.album) } }] : []
    })
  } finally {
    db.close()
  }
}

/** beets' `explicit` flexible attribute, as stored. */
export function explicitFlags(ids: number[]): Map<number, string> {
  const db = open()
  try {
    const find = db.prepare("SELECT value FROM item_attributes WHERE entity_id = ? AND key = 'explicit'")
    const flags = new Map<number, string>()
    for (const id of ids) {
      const row = find.get(id)
      if (row?.value != null) flags.set(id, String(row.value))
    }
    return flags
  } finally {
    db.close()
  }
}

function toItem(row: Record<string, unknown>): Item {
  const item = { ...row, genre: genre(row.genres) } as unknown as Item
  // beets doesn't store file sizes; bitrate * duration avoids a stat of every file on the array
  item.size = Math.round(((item.bitrate ?? 0) * (item.length ?? 0)) / 8)
  return item
}

/** beets stores lists joined by a literal "\␀". */
function genre(value: unknown): string {
  return typeof value === 'string' ? value.split('\\␀')[0] : ''
}
