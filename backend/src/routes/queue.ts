import { Router, type Response } from 'express'
import { carryOptions } from '../lib/carryover.js'
import { cancelJob, deleteFailure, retryJob } from '../lib/quarantine.js'
import { readJobs } from '../lib/queue.js'

const router = Router()

router.get('/', (_req, res) => {
  try {
    res.json(readJobs().map(({ id, at, label, state, error, conflict, items }) => ({
      id, at, label, state, error, tracks: items.length, conflict: conflict && { code: 'carryover', error, ...conflict },
    })))
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
})

router.delete('/:id', (req, res) => answer(res, cancelJob(req.params.id)))
router.post('/:id/retry', (req, res) => answer(res, retryJob(req.params.id, carryOptions(req.body))))

async function answer(res: Response, step: Promise<void>) {
  try {
    await step
    res.json({ ok: true })
  } catch (err) {
    const known = deleteFailure(err)
    res.status(known?.status ?? 500).json(known?.body ?? { error: String(err) })
  }
}

export default router
