import { Router } from 'express'
import { getLibrary } from '../services/library.js'
import type { Stats } from '../types/beets.js'

const router = Router()

router.get('/', async (_req, res) => {
  try {
    const { albums, items } = await getLibrary()
    const formatCounts: Record<string, number> = {}
    for (const i of items) formatCounts[i.format] = (formatCounts[i.format] ?? 0) + 1
    const stats: Stats = {
      albums: albums.length,
      items: items.length,
      totalSize: items.reduce((s, i) => s + i.size, 0),
      totalDuration: items.reduce((s, i) => s + (i.length ?? 0), 0),
      formatCounts,
    }
    res.json(stats)
  } catch (err) {
    res.status(502).json({ error: String(err) })
  }
})

export default router
