import { Router } from 'express'
import { visibleLibrary } from '../lib/queue.js'
import type { Library } from '../services/library.js'
import { findDuplicates } from '../lib/duplicates.js'
import { logger } from '../lib/logger.js'
import type { DuplicateGroup } from '../types/beets.js'

const router = Router()
let cached: { library: Library; groups: DuplicateGroup[] } | undefined

router.get('/', async (_req, res) => {
  try {
    const library = await visibleLibrary()
    if (cached?.library !== library) cached = { library, groups: findDuplicates(library.albums) }
    res.json(cached.groups)
  } catch (err) {
    logger.error(`GET /api/duplicates: ${String(err)}`)
    res.status(502).json({ error: String(err) })
  }
})

export default router
