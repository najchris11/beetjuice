import { useState } from 'react'
import { useQueue, useQueueAction } from '../hooks/useBeets.ts'
import { addToast } from '../hooks/useToast.ts'
import type { CarryAnswer, QueuedDelete } from '../types/beets.ts'
import CarryoverDialog from './CarryoverDialog.tsx'

const button = 'px-2.5 py-1 rounded-md text-xs font-medium bg-white/[0.06] hover:bg-white/[0.12] text-[var(--text-primary)] transition-all disabled:opacity-50'

/** Deletes waiting for music-apply, and queued ones that stopped. Hidden while there are none. */
export default function QueueBar() {
  const { data: jobs, error } = useQueue()
  const action = useQueueAction()
  const [answering, setAnswering] = useState<string | null>(null)
  if (error) {
    return <p role="alert" className="max-w-7xl mx-auto px-6 pt-4 text-sm text-red-300">Couldn’t load the delete queue: {error.message}</p>
  }
  if (!jobs?.length) return null

  const act = (job: QueuedDelete, retry?: Partial<CarryAnswer>) => action.mutate({ id: job.id, retry }, {
    onError: err => addToast('error', 'That didn’t work', err.message),
    onSettled: () => setAnswering(null),
  })
  const waiting = jobs.filter(j => j.state === 'waiting').length
  const asked = jobs.find(j => j.id === answering && j.conflict)

  return (
    <section aria-label="Delete queue" className="max-w-7xl mx-auto px-6 pt-4">
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-3 text-sm">
        {waiting > 0 && (
          <p className="text-[var(--text-secondary)]">
            {waiting} delete{waiting === 1 ? '' : 's'} waiting for music-apply to finish. {waiting === 1 ? 'It runs' : 'They run'} by {waiting === 1 ? 'itself' : 'themselves'}.
          </p>
        )}
        <ul className="max-h-60 overflow-y-auto">
          {jobs.map(job => (
            <li key={job.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
              <div className="flex-1 min-w-48 break-words">
                <span className="text-[var(--text-primary)]">{job.label}</span>
                {job.tracks > 1 && <span className="text-[var(--text-muted)]"> · {job.tracks} tracks</span>}
                {job.state !== 'waiting' && (
                  <p className={job.state === 'failed' ? 'text-xs text-red-300' : 'text-xs text-amber-300'}>Not deleted. {job.error}</p>
                )}
              </div>
              {job.state === 'question' && <button className={button} disabled={action.isPending} onClick={() => setAnswering(job.id)}>Answer</button>}
              {job.state === 'failed' && <button className={button} disabled={action.isPending} onClick={() => act(job, {})}>Try again</button>}
              <button className={button} disabled={action.isPending} onClick={() => act(job)}>{job.state === 'waiting' ? 'Cancel' : 'Dismiss'}</button>
            </li>
          ))}
        </ul>
      </div>
      {asked && (
        <CarryoverDialog
          key={asked.id}
          ask={{ conflict: asked.conflict!, again: answer => act(asked, answer) }}
          onCancel={() => setAnswering(null)}
          loading={action.isPending}
        />
      )}
    </section>
  )
}
