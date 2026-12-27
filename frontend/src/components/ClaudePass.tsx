import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useClaudePass, useDeleteClaudeCopies } from '../hooks/useBeets.ts'
import ConfirmDialog from './ConfirmDialog.tsx'
import CarryoverDialog, { carryoverOf, withAnswer, type Ask } from './CarryoverDialog.tsx'
import FormatBadge from './FormatBadge.tsx'
import { addToast, toastQueued } from '../hooks/useToast.ts'
import { formatBitrate, formatDuration, formatSamplerate } from '../utils/format.ts'
import type { CarryAnswer, ClaudeCopy, ClaudeGroup } from '../types/beets.ts'

const DISMISSED_KEY = 'beetjuice:dismissed-claude'
const PAGE = 50
type Filter = 'all' | 'sure' | 'likely' | 'album'

function loadDismissed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]'))
  } catch {
    return new Set()
  }
}

const name = (g: ClaudeGroup, c: ClaudeCopy) => g.kind === 'album' ? c.album : c.title

function Copy({ group, copy, onDelete }: { group: ClaudeGroup; copy: ClaudeCopy; onDelete: () => void }) {
  return (
    <div className="p-4 flex gap-3 min-w-0">
      <img
        src={`/api/albums/${copy.albumId}/art`}
        alt=""
        loading="lazy"
        className="w-14 h-14 shrink-0 rounded-lg object-cover bg-[var(--bg-secondary)]"
        onError={e => { e.currentTarget.style.visibility = 'hidden' }}
      />
      <div className="min-w-0 flex-1 space-y-1">
        <Link to={`/album/${copy.albumId}`} className="text-sm font-medium text-[var(--text-primary)] hover:text-purple-300 block break-words">
          {name(group, copy)}
        </Link>
        <p className="text-xs text-[var(--text-muted)] break-words">
          {copy.artist}{group.kind === 'song' && copy.album !== copy.title && ` · ${copy.album}`}
        </p>
        <div className="flex items-center gap-2 flex-wrap text-xs text-[var(--text-muted)] tabular-nums">
          {copy.formats.map(f => <FormatBadge key={f} format={f} size="xs" />)}
          {group.kind === 'album' && <span>{copy.itemIds.length} tracks</span>}
          <span>{formatDuration(copy.duration)}</span>
          <span>{formatBitrate(copy.bitrate)}</span>
          {copy.samplerate > 0 && <span>{formatSamplerate(copy.samplerate)}{copy.bitdepth > 0 && ` / ${copy.bitdepth}bit`}</span>}
        </div>
        {(copy.rating > 0 || copy.playlists.length > 0) && (
          <p className="text-xs text-amber-300 break-words">
            {[copy.rating > 0 && `${copy.rating}★`, copy.playlists.length > 0 && `In ${copy.playlists.join(', ')}`].filter(Boolean).join(' · ')}
          </p>
        )}
        {copy.keep
          ? <p className="text-xs font-medium text-emerald-300">Suggested keep</p>
          : <button onClick={onDelete} className="text-xs py-1 text-red-400 hover:text-red-300">Delete this copy</button>}
      </div>
    </div>
  )
}

export default function ClaudePass() {
  const { data, isLoading, error } = useClaudePass()
  const remove = useDeleteClaudeCopies()
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [shown, setShown] = useState(PAGE)
  const [dismissed, setDismissed] = useState(loadDismissed)
  const [confirm, setConfirm] = useState<{ group: ClaudeGroup; copies: ClaudeCopy[] } | null>(null)
  const [ask, setAsk] = useState<Ask | null>(null)

  const saveDismissed = (next: Set<string>) => {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...next]))
    setDismissed(next)
  }

  const open = useMemo(() => (data?.groups ?? []).filter(g => !dismissed.has(g.id)), [data, dismissed])
  const inFilter = (g: ClaudeGroup, f: Filter) =>
    f === 'all' || (f === 'album' ? g.kind === 'album' : g.kind === 'song' && g.confidence === f)
  const q = search.trim().toLowerCase()
  const visible = open.filter(g => inFilter(g, filter) &&
    (!q || g.copies.some(c => [c.title, c.artist, c.album].some(v => v.toLowerCase().includes(q)))))

  if (isLoading) return <div className="rounded-xl skeleton h-64" />
  if (error) return <p className="text-sm text-red-300">Couldn’t load Claude’s pass: {String(error)}</p>
  if (!data?.at) return <p className="text-sm text-[var(--text-muted)]">No pass has been saved yet.</p>

  const filters: { key: Filter; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'sure', label: 'Clear duplicates' },
    { key: 'likely', label: 'Check first' },
    { key: 'album', label: 'Albums' },
  ]
  const hidden = data.groups.length - open.length
  const extras = (group: ClaudeGroup) => group.copies.filter(c => !c.keep)
  const carried = confirm && [
    confirm.copies.some(c => c.rating > 0) && 'star ratings',
    confirm.copies.some(c => c.playlists.length > 0) && 'playlist spots',
  ].filter(Boolean).join(' and ')

  const submit = (target: { group: ClaudeGroup; copies: ClaudeCopy[] }, carry?: CarryAnswer) =>
    remove.mutate({ id: target.group.id, copies: target.copies.map(c => c.index), carry }, {
      onSuccess: r => {
        const n = r.queued || r.removed
        const what = `${n} track${n === 1 ? '' : 's'}`
        if (r.queued) toastQueued(what)
        else addToast('success', 'Moved to quarantine', `${what} removed from the library.`)
        setConfirm(null)
        setAsk(null)
      },
      onError: err => {
        const conflict = carryoverOf(err)
        if (conflict) setAsk({ conflict, again: a => submit(target, withAnswer(carry, a)) })
        else { addToast('error', 'Delete failed', String(err)); setAsk(null) }
        setConfirm(null)
      },
    })

  return (
    <div className="space-y-4">
      <p className="text-sm text-[var(--text-muted)]">
        Claude went through the library once, on {new Date(data.at).toLocaleDateString()}. {open.length} groups left to review.
        {hidden > 0 && (
          <> {hidden} dismissed. <button onClick={() => saveDismissed(new Set())} className="text-purple-400 hover:text-purple-300">Bring back</button></>
        )}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        {filters.map(f => (
          <button
            key={f.key}
            onClick={() => { setFilter(f.key); setShown(PAGE) }}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium ${filter === f.key ? 'bg-[var(--accent-subtle)] text-purple-300' : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'}`}
          >
            {f.label} ({open.filter(g => inFilter(g, f.key)).length})
          </button>
        ))}
        <input
          type="search"
          value={search}
          onChange={e => { setSearch(e.target.value); setShown(PAGE) }}
          placeholder="Search artist, title or album…"
          aria-label="Search duplicates"
          className="sm:ml-auto w-full sm:w-64 px-3 py-1.5 rounded-lg text-sm bg-[var(--bg-card)] border border-[var(--border-subtle)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-purple-500/50"
        />
      </div>

      {visible.length === 0 && <p className="text-sm text-[var(--text-muted)] py-8 text-center">Nothing to review here.</p>}

      {visible.slice(0, shown).map(group => (
        <div key={group.id} className="rounded-xl border border-[var(--border-subtle)] overflow-hidden bg-[var(--bg-card)]">
          <div className="px-4 py-3 bg-[var(--bg-secondary)] border-b border-[var(--border-subtle)] flex flex-wrap items-center gap-x-4 gap-y-2">
            <p className="text-sm text-[var(--text-secondary)] flex-1 min-w-[16rem]">
              {group.confidence === 'likely' && <span className="text-amber-300 font-medium">Check first. </span>}
              {group.reason}
            </p>
            <button onClick={() => saveDismissed(new Set(dismissed).add(group.id))} className="text-xs py-1 text-[var(--text-muted)] hover:text-[var(--text-secondary)]">
              Not a duplicate
            </button>
            {extras(group).length > 1 && (
              <button onClick={() => setConfirm({ group, copies: extras(group) })} className="text-xs py-1 text-red-400 hover:text-red-300">
                Delete all {extras(group).length} extras
              </button>
            )}
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(16rem,1fr))]">
            {[...group.copies].sort((a, b) => Number(b.keep) - Number(a.keep)).map(copy => (
              <Copy key={copy.index} group={group} copy={copy} onDelete={() => setConfirm({ group, copies: [copy] })} />
            ))}
          </div>
        </div>
      ))}

      {visible.length > shown && (
        <button onClick={() => setShown(s => s + PAGE)} className="w-full py-2 rounded-lg text-sm bg-white/[0.04] text-[var(--text-secondary)] hover:bg-white/[0.08]">
          Show {Math.min(PAGE, visible.length - shown)} more
        </button>
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.copies.length > 1 ? `Delete ${confirm.copies.length} copies` : 'Delete this copy'}
          description={[
            confirm.copies.map(c => `• ${c.artist} — ${name(confirm.group, c)} (${c.formats.join(', ')}${confirm.group.kind === 'album' ? `, ${c.itemIds.length} tracks` : `, on ${c.album}`})`).join('\n'),
            carried && `Its ${carried}, hearts and plays move to the copy you keep.`,
            'Files move to quarantine and are added to the Deleted list.',
          ].filter(Boolean).join('\n\n')}
          onConfirm={() => submit(confirm)}
          onCancel={() => setConfirm(null)}
          loading={remove.isPending}
        />
      )}
      {ask && <CarryoverDialog ask={ask} onCancel={() => setAsk(null)} loading={remove.isPending} />}
    </div>
  )
}
