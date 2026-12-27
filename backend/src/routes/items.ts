import { Router } from 'express'
import { getLibrary } from '../services/library.js'
import { deleteFailure, quarantineItems, StaleError } from '../lib/quarantine.js'
import { carryOptions } from '../lib/carryover.js'
import { logger } from '../lib/logger.js'

const router = Router()

router.get('/', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim().toLowerCase()
    const { items } = await getLibrary()
    res.json(q
      ? items.filter(i => [i.title, i.artist, i.albumartist, i.album].some(v => v?.toLowerCase().includes(q)))
      : items)
  } catch (err) {
    res.status(502).json({ error: String(err) })
  }
})

router.get('/:id', async (req, res) => {
  try {
    const item = await findItem(Number(req.params.id))
    if (!item) {
      res.status(404).json({ error: 'Track not found' })
      return
    }
    res.json(item)
  } catch (err) {
    res.status(502).json({ error: String(err) })
  }
})

router.delete('/:id', async (req, res) => {
  const itemId = Number(req.params.id)
  try {
    let label = ''
    const { quarantined } = await quarantineItems(async () => {
      const item = await findItem(itemId)
      if (!item) throw new StaleError(404, 'Track not found')
      label = `"${item.title}" by ${item.artist}`
      return { items: [item], removal: { mode: 'track', ...carryOptions(req.body) } }
    })
    logger.info(`deleted item ${itemId} ${label}`)
    res.json({ ok: true, quarantined })
  } catch (err) {
    const known = deleteFailure(err)
    if (known) {
      res.status(known.status).json(known.body)
      return
    }
    logger.error(`delete item ${itemId} failed: ${String(err)}`)
    res.status(502).json({ error: String(err) })
  }
})

async function findItem(id: number) {
  return (await getLibrary()).items.find(i => i.id === id)
}

export default router
