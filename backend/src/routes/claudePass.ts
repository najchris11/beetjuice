import { Router } from 'express'
import fs from 'node:fs/promises'
import { deleteFailure, deleteOrQueue, StaleError } from '../lib/quarantine.js'
import { visibleLibrary } from '../lib/queue.js'
import { carryOptions } from '../lib/carryover.js'
import { logger } from '../lib/logger.js'
import type { ClaudeCopy, ClaudeGroup, ClaudePass, Item } from '../types/beets.js'

/**
 * A one-time review of the library, saved as JSON by the person who ran it. It is joined with the live
 * library on every request, so copies deleted since then drop out and settled groups disappear.
 */
interface SavedItem { id: number; title: string; length: number; mb_trackid?: string; path?: string; rating?: number; playlists?: string[] }
interface SavedGroup {
  id: string
  kind: 'song' | 'album'
  confidence: 'sure' | 'likely'
  reason: string
  copies: { keep: boolean; items: SavedItem[] }[]
}
interface SavedPass { at: string; groups: SavedGroup[] }

const passFile = () => process.env.CLAUDE_PASS_PATH || '/data/claude-pass.json'
const router = Router()

router.get('/', async (_req, res) => {
  try {
    res.json(await livePass())
  } catch (err) {
    logger.error(`GET /api/claude-pass: ${String(err)}`)
    res.status(502).json({ error: String(err) })
  }
})

/** Quarantine chosen copies of one group. Always leaves at least one copy. */
router.post('/:id/delete', async (req, res) => {
  try {
    const { removed, quarantined, queued } = await deleteOrQueue(async () => {
      // Read when this delete's turn comes, so copies deleted by an earlier request have dropped out
      const group = (await livePass()).groups.find(g => g.id === req.params.id)
      const wanted = new Set((req.body as { copies?: number[] }).copies)
      const chosen = group?.copies.filter(c => wanted.has(c.index)) ?? []
      if (!group || chosen.length === 0 || chosen.length !== wanted.size) {
        throw new StaleError(409, 'This group changed since the page loaded. Reload and try again.')
      }
      if (chosen.length === group.copies.length) throw new StaleError(400, 'That would delete every copy.')
      // A reused beets id can pass on title and length; deleting needs more than that
      if (group.copies.some(c => !c.stable)) {
        throw new StaleError(409, 'This pass was saved without track paths, so beetjuice can\'t be sure these are still the same tracks. '
          + 'Run scripts/claude-pass-add-ids.mjs on the saved pass, then reload.')
      }
      const byId = new Map((await visibleLibrary()).items.map(i => [i.id, i]))
      const live = (ids: number[]) => ids.map(id => byId.get(id)).filter(i => i !== undefined)
      return {
        items: live(chosen.flatMap(c => c.itemIds)),
        removal: {
          mode: group.kind === 'song' ? 'claude-song' : 'claude-album',
          pool: live(group.copies.filter(c => !wanted.has(c.index)).flatMap(c => c.itemIds)),
          ...carryOptions(req.body),
        },
      }
    })
    res.status(queued ? 202 : 200).json({ ok: true, removed, quarantined, queued })
  } catch (err) {
    const known = deleteFailure(err)
    if (known) {
      res.status(known.status).json(known.body)
      return
    }
    logger.error(`claude pass delete ${req.params.id} failed: ${String(err)}`)
    res.status(502).json({ error: String(err) })
  }
})

export async function livePass(): Promise<ClaudePass> {
  let saved: SavedPass
  try {
    saved = JSON.parse(await fs.readFile(passFile(), 'utf8')) as SavedPass
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { at: null, groups: [] }
    throw err
  }
  const { items, byAlbum } = await visibleLibrary()
  const byId = new Map(items.map(i => [i.id, i]))
  const albumOf = new Map<number, number>()
  for (const [albumId, tracks] of byAlbum) for (const t of tracks) albumOf.set(t.id, albumId)

  const groups: ClaudeGroup[] = []
  for (const g of saved.groups) {
    const copies = g.copies.map((c, index): ClaudeCopy | null => {
      const live = c.items.flatMap(s => {
        const item = byId.get(s.id)
        return item && sameTrack(item, s) ? [{ item, s }] : []
      })
      if (live.length === 0) return null
      return summarize(index, c.keep, live, albumOf.get(live[0].item.id) ?? 0)
    }).filter(c => c !== null)
    // Nothing left to compare once a copy is gone; nothing to suggest once the keeper is gone
    if (copies.length > 1 && copies.some(c => c.keep)) {
      groups.push({ id: g.id, kind: g.kind, confidence: g.confidence, reason: g.reason, copies })
    }
  }
  return { at: saved.at, groups }
}

/**
 * beets can reuse the id of a deleted track: make sure it is still the same song. Same MusicBrainz
 * recording if the pass saved one, else same title and length; and same file if the pass saved it.
 */
export function sameTrack(item: Item, s: SavedItem): boolean {
  const id = s.mb_trackid ? item.mb_trackid === s.mb_trackid : item.title === s.title && Math.abs(item.length - s.length) < 0.5
  return id && (!s.path || item.path === s.path)
}

function summarize(index: number, keep: boolean, live: { item: Item; s: SavedItem }[], albumId: number): ClaudeCopy {
  const items = live.map(l => l.item)
  const first = items[0]
  return {
    index,
    keep,
    albumId,
    itemIds: items.map(i => i.id),
    title: first.title,
    artist: first.artist,
    album: first.album || first.title,
    formats: [...new Set(items.map(i => i.format))],
    bitrate: Math.round(items.reduce((s, i) => s + (i.bitrate ?? 0), 0) / items.length),
    samplerate: Math.max(...items.map(i => i.samplerate ?? 0)),
    bitdepth: Math.max(...items.map(i => i.bitdepth ?? 0)),
    duration: items.reduce((s, i) => s + (i.length ?? 0), 0),
    rating: Math.max(0, ...live.map(l => l.s.rating ?? 0)),
    playlists: [...new Set(live.flatMap(l => l.s.playlists ?? []))],
    stable: live.every(({ item, s }) => (!!s.path && item.path === s.path) || (!!s.mb_trackid && item.mb_trackid === s.mb_trackid)),
  }
}

export default router
