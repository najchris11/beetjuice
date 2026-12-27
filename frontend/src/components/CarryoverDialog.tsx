import { useState } from 'react'
import { ApiError } from '../hooks/useBeets.ts'
import { formatDuration } from '../utils/format.ts'
import type { CarryAnswer, CarryBrief, Carryover } from '../types/beets.ts'

/** A delete the server sent back with a question, and how to send it again with the answers. */
export interface Ask {
  conflict: Carryover
  again: (answer: CarryAnswer) => void
}

export function carryoverOf(err: unknown): Carryover | undefined {
  const body = err instanceof ApiError && err.status === 409 ? err.body as Carryover | undefined : undefined
  return body?.code === 'carryover' ? body : undefined
}

/** Answers add up: a second question only covers what the first answers didn't. */
export function withAnswer(prev: CarryAnswer | undefined, next: CarryAnswer): CarryAnswer {
  return { keepers: { ...prev?.keepers, ...next.keepers }, allowUnmatched: [...new Set([...prev?.allowUnmatched ?? [], ...next.allowUnmatched])] }
}

const version = (t: CarryBrief) => t.explicit === '1' ? ' · explicit' : t.explicit === '0' ? ' · clean' : ''
const label = (t: CarryBrief) => `${t.artist} — ${t.title} · ${t.album} · ${t.format} · ${formatDuration(t.length)}${version(t)} · ${t.path}`

export default function CarryoverDialog({ ask, onCancel, loading = false }: { ask: Ask; onCancel: () => void; loading?: boolean }) {
  const { needsKeeper, unmatched } = ask.conflict
  const [picked, setPicked] = useState<Record<number, string>>({})
  const [lose, setLose] = useState(false)
  const albums = [...new Set(needsKeeper.flatMap(n => n.candidates.map(c => c.album)))]
  const ready = needsKeeper.every(n => picked[n.item.id]) && (unmatched.length === 0 || lose)

  const pickAlbum = (album: string) => setPicked(p => {
    const next = { ...p }
    for (const n of needsKeeper) {
      const c = n.candidates.find(c => c.album === album)
      if (c) next[n.item.id] = String(c.id)
    }
    return next
  })

  const submit = () => {
    const keepers: Record<number, number | null> = {}
    for (const n of needsKeeper) keepers[n.item.id] = picked[n.item.id] === 'none' ? null : Number(picked[n.item.id])
    ask.again({ keepers, allowUnmatched: unmatched.map(t => t.id) })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm fade-in p-4">
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-[var(--bg-card)] border border-[var(--border-default)] p-6 shadow-2xl shadow-black/50 space-y-4">
        <h2 className="text-lg font-semibold text-[var(--text-primary)]">Before these go</h2>

        {needsKeeper.length > 0 && (
          <div className="space-y-3">
            <p className="text-sm text-[var(--text-secondary)]">
              These tracks have ratings, hearts, plays or playlist spots. Pick the copy that takes them over.
            </p>
            {needsKeeper.length > 1 && albums.length > 1 && (
              <select
                value=""
                onChange={e => pickAlbum(e.target.value)}
                aria-label="Use one album's copies for all"
                className="w-full px-3 py-1.5 rounded-lg text-sm bg-[var(--bg-secondary)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              >
                <option value="">Use the copies on one album for all…</option>
                {albums.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
            )}
            {needsKeeper.map(({ item, candidates }) => (
              <div key={item.id} className="space-y-1">
                <p className="text-sm text-[var(--text-primary)] break-words">{label(item)}</p>
                <select
                  value={picked[item.id] ?? ''}
                  onChange={e => setPicked(p => ({ ...p, [item.id]: e.target.value }))}
                  aria-label={`Copy that keeps the data of ${item.title}`}
                  className="w-full px-3 py-1.5 rounded-lg text-sm bg-[var(--bg-secondary)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
                >
                  <option value="" disabled>Choose the copy that stays…</option>
                  {candidates.map(c => <option key={c.id} value={c.id}>{label(c)}</option>)}
                  <option value="none">Don’t carry over (its ratings and playlist spots are lost)</option>
                </select>
              </div>
            ))}
          </div>
        )}

        {unmatched.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm text-amber-300">
              No other copy of these was found, so their ratings, plays and playlist spots can’t move anywhere:
            </p>
            <ul className="text-sm text-[var(--text-secondary)] space-y-0.5">
              {unmatched.map(t => <li key={t.id} className="break-words">• {label(t)}</li>)}
            </ul>
            <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
              <input type="checkbox" checked={lose} onChange={e => setLose(e.target.checked)} />
              Delete them anyway
            </label>
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          <button
            onClick={onCancel}
            disabled={loading}
            className="px-4 py-2 rounded-lg text-sm font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-white/[0.06] transition-all disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={submit}
            disabled={loading || !ready}
            className="px-4 py-2 rounded-lg text-sm font-medium bg-red-600/90 hover:bg-red-500 text-white transition-all disabled:opacity-50 shadow-lg shadow-red-500/20"
          >
            {loading ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      </div>
    </div>
  )
}
