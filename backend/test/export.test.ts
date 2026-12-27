import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import playlistRoutes from '../dist/routes/playlists.js'

const music = fs.mkdtempSync(path.join(os.tmpdir(), 'bj-export-'))
process.env.MUSIC_PATH = music
process.env.BEETS_LIBRARY_PATH = path.join(music, 'clean')
fs.mkdirSync(path.join(music, 'clean'))
const srv = express().use(express.json()).use(playlistRoutes).listen(0, '127.0.0.1')
await new Promise(r => srv.once('listening', r))
after(() => { srv.close(); fs.rmSync(music, { recursive: true, force: true }) })

const staged = path.join(music, '_import', 'Mix')
function put(file: string, text: string): string {
  const full = path.join(music, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text)
  return full
}
async function exportMix(...sources: string[]) {
  const r = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/export`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playlistName: 'Mix', navidrome: { playlistsPath: '_playlists' }, tracks: sources.map(sourcePath => ({ mode: 'stage', title: 'T', artist: 'A', duration: 1, sourcePath })) }),
  })
  const lines = fs.readFileSync(path.join(music, 'clean/_playlists/Mix.m3u'), 'utf8').split('\n').filter(l => l && !l.startsWith('#'))
  return { result: await r.json() as { stagedFiles: number; skippedFiles: number }, lines }
}
const files = () => Object.fromEntries(fs.readdirSync(staged).sort().map(f => [f, fs.readFileSync(path.join(staged, f), 'utf8')]))

test('exporting never replaces or loses a file', async () => {
  // Two different songs with one file name, lyrics on each
  const one = put('a/01 Song.flac', 'one'), two = put('b/01 Song.flac', 'two')
  put('a/01 Song.lrc', 'words one')
  put('b/01 Song.lrc', 'words two')
  const first = await exportMix(one, two, one)
  assert.deepEqual(files(), { '01 Song (2).flac': 'two', '01 Song (2).lrc': 'words two', '01 Song.flac': 'one', '01 Song.lrc': 'words one' })
  assert.deepEqual(first.lines, ['_import/Mix/01 Song.flac', '_import/Mix/01 Song (2).flac', '_import/Mix/01 Song.flac'], 'a source listed twice points at one file')

  // Again, from the staging folder itself, plus a third song of that name and one whose lyrics name is taken
  put('_import/Mix/02 Other.lrc', 'stray')
  const other = put('c/02 Other.flac', 'other')
  put('c/02 Other.lrc', 'words other')
  const again = await exportMix(path.join(staged, '01 Song.flac'), put('c/01 Song.flac', 'three'), other)
  assert.deepEqual(files(), {
    '01 Song (2).flac': 'two', '01 Song (2).lrc': 'words two', '01 Song (3).flac': 'three', '01 Song.flac': 'one', '01 Song.lrc': 'words one',
    '02 Other (2).flac': 'other', '02 Other (2).lrc': 'words other', '02 Other.lrc': 'stray',
  })
  assert.deepEqual(again.lines, ['_import/Mix/01 Song.flac', '_import/Mix/01 Song (3).flac', '_import/Mix/02 Other (2).flac'])

  // Two exports at once
  const twins = [1, 2, 3, 4, 5, 6].map(n => put(`t${n}/05 Twin.flac`, `twin ${n}`))
  await Promise.all(twins.map(t => exportMix(t)))
  assert.deepEqual(Object.entries(files()).filter(([f]) => f.startsWith('05')).map(([, text]) => text).sort(), twins.map((_, i) => `twin ${i + 1}`))

  assert.equal((await exportMix(path.join(music, 'gone/03 Gone.flac'), other.replace('02', '99'), path.join(staged, '01 Song.flac'))).result.skippedFiles, 2)
})
