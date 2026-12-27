import { Router } from 'express'
import { readDeleted } from '../lib/quarantine.js'

const LIMIT = 500
const router = Router()

router.get('/', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim().toLowerCase()
    const all = await readDeleted()
    const matches = q
      ? all.filter(r => [r.artist, r.albumartist, r.title, r.album].some(v => v?.toLowerCase().includes(q)))
      : all
    res.json({ total: all.length, matching: matches.length, rows: matches.slice(0, LIMIT) })
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
})

export default router
