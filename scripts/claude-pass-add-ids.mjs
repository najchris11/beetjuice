#!/usr/bin/env node
// One-time: give every track saved in Claude's pass its beets path and MusicBrainz recording id, so
// beetjuice can tell it from a track that later got the same beets id.
//
// The database MUST be the beets library snapshot the pass was made from, not today's library:
// since then beets may have given a deleted track's id to another track with the same title and length.
//
// A track gets them only when id, title and length (within 0.5 s) match the snapshot, and only where
// the pass has none yet: a saved path or MusicBrainz id is never overwritten. Nothing is dropped; a
// backup is written first.
//
//   node scripts/claude-pass-add-ids.mjs /data/claude-pass.json /path/to/library-snapshot-the-pass-used.db
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const [file, dbPath] = process.argv.slice(2)
if (!file || !dbPath) {
  console.error('usage: claude-pass-add-ids.mjs <claude-pass.json> <the beets library.db snapshot the pass was made from>')
  process.exit(2)
}
const text = fs.readFileSync(file, 'utf8')
const pass = JSON.parse(text)
const db = new DatabaseSync(dbPath, { readOnly: true })
const find = db.prepare('SELECT title, length, cast(path as text) AS path, mb_trackid FROM items WHERE id = ?')

let added = 0, skipped = 0, total = 0
for (const group of pass.groups ?? []) {
  for (const copy of group.copies ?? []) {
    for (const item of copy.items ?? []) {
      total++
      if (item.path || item.mb_trackid) {
        skipped++ // already has an identity: never replaced
        continue
      }
      const row = find.get(item.id)
      if (!row || row.title !== item.title || Math.abs(row.length - item.length) >= 0.5) {
        skipped++
        continue
      }
      item.path = row.path
      if (row.mb_trackid) item.mb_trackid = row.mb_trackid
      added++
    }
  }
}
db.close()

const backup = `${file}.bak-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
fs.writeFileSync(backup, text, { flag: 'wx' })
fs.writeFileSync(`${file}.tmp`, JSON.stringify(pass, null, 1))
fs.renameSync(`${file}.tmp`, file)
console.log(`${added} of ${total} tracks given a path; ${skipped} left as they were (already had one, or not the same in the snapshot). Backup: ${backup}`)
