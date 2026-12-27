import { Router } from 'express'
import fs from 'node:fs/promises'
import { deleteFailure, deleteOrQueue, StaleError } from '../lib/quarantine.js'
import { visibleLibrary } from '../lib/queue.js'
import { carryOptions } from '../lib/carryover.js'
import type { AlbumSummary } from '../types/beets.js'
import { resolvePath } from '../lib/files.js'
import { readCover } from '../lib/tags.js'
import { logger } from '../lib/logger.js'

const router = Router()

router.get('/', async (_req, res) => {
  try {
    const { albums, singles } = await visibleLibrary()
    res.json([...albums, ...singles])
  } catch (err) {
    logger.error(`GET /api/albums: ${String(err)}`)
    res.status(502).json({ error: String(err) })
  }
})

router.get('/:id', async (req, res) => {
  try {
    const album = await findAlbum(Number(req.params.id))
    if (!album) {
      res.status(404).json({ error: 'Album not found' })
      return
    }
    res.json(album)
  } catch (err) {
    res.status(502).json({ error: String(err) })
  }
})

// Covers are embedded in the tracks; the library keeps no cover files
router.get('/:id/art', async (req, res) => {
  try {
    const [first] = await getAlbumItems(Number(req.params.id))
    const art = first && await readCover(resolvePath(first.path))
    if (!art) {
      res.status(404).end()
      return
    }
    res.set('Content-Type', art.contentType)
    res.set('Cache-Control', 'public, max-age=86400')
    res.send(art.data)
  } catch {
    res.status(404).end()
  }
})

router.get('/:id/items', async (req, res) => {
  try {
    const items = await getAlbumItems(Number(req.params.id))
    res.json(await Promise.all(items.map(async item => ({
      ...item,
      size: await fs.stat(resolvePath(item.path)).then(s => s.size, () => 0),
    }))))
  } catch (err) {
    res.status(502).json({ error: String(err) })
  }
})

/**
 * Delete one or more albums as one batch, so no selected album is ever the copy that keeps the
 * ratings. `group`: the other albums the Duplicates page shows with them.
 */
router.post('/delete', async (req, res) => {
  const body = req.body as { ids?: unknown; group?: unknown }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(Number.isInteger) as number[])] : []
  try {
    let albums: AlbumSummary[] = []
    const { quarantined, queued } = await deleteOrQueue(async () => {
      const found = await Promise.all(ids.map(findAlbum))
      if (ids.length === 0 || found.some(a => !a)) throw new StaleError(404, 'Album not found. Reload and try again.')
      albums = found as AlbumSummary[]
      const group = Array.isArray(body.group) ? body.group.filter(Number.isInteger) as number[] : []
      const others = await Promise.all(group.filter(id => !ids.includes(id)).map(findAlbum))
      const tracks = await Promise.all(ids.map(getAlbumItems))
      return {
        items: tracks.flat(),
        removal: { mode: 'albums', albums: tracks, groupHasOthers: others.some(a => a), ...carryOptions(req.body) },
      }
    })
    for (const a of albums) logger.info(`${queued ? 'queued' : 'deleted'} album ${a.id} "${a.album}" by ${a.albumartist}`)
    res.status(queued ? 202 : 200).json({ ok: true, quarantined, queued })
  } catch (err) {
    const known = deleteFailure(err)
    if (known) {
      res.status(known.status).json(known.body)
      return
    }
    logger.error(`delete albums ${ids.join(',')} failed: ${String(err)}`)
    res.status(502).json({ error: `Failed to delete: ${String(err)}` })
  }
})

async function getAlbumItems(id: number) {
  return (await visibleLibrary()).byAlbum.get(id) ?? []
}

async function findAlbum(id: number) {
  const { albums, singles } = await visibleLibrary()
  return (id < 0 ? singles : albums).find(a => a.id === id)
}

export default router
