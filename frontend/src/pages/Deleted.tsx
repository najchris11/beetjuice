import { useDeferredValue, useState } from 'react'
import { useDeleted } from '../hooks/useBeets.ts'

export default function Deleted() {
  const [search, setSearch] = useState('')
  const { data, error, isLoading } = useDeleted(useDeferredValue(search))

  return (
    <div className="max-w-7xl mx-auto space-y-6 fade-in">
      <div>
        <h1 className="text-3xl font-bold text-[var(--text-primary)] mb-1">Deleted</h1>
        <p className="text-[var(--text-muted)] text-sm">
          {data ? `${data.total.toLocaleString()} tracks taken out of the library, newest first.` : 'Tracks taken out of the library.'}
          {data && data.matching > data.rows.length && ` Showing ${data.rows.length} of ${data.matching.toLocaleString()}; search to narrow.`}
        </p>
      </div>

      <input
        type="search"
        value={search}
        onChange={e => setSearch(e.target.value)}
        placeholder="Search artist, title or album…"
        className="w-full max-w-md px-4 py-2 rounded-lg text-sm bg-[var(--bg-card)] border border-[var(--border-subtle)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-purple-500/50"
      />

      {error && <p className="text-sm text-red-300">Couldn’t load the deleted list: {String(error)}</p>}
      {isLoading && <div className="h-64 skeleton rounded-xl" />}
      {data && data.rows.length === 0 && <p className="text-sm text-[var(--text-muted)]">Nothing here.</p>}

      {data && data.rows.length > 0 && (
        <div className="rounded-xl border border-[var(--border-subtle)] overflow-x-auto bg-[var(--bg-card)]">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-xs text-[var(--text-muted)] uppercase tracking-wider text-left">
                <th className="px-4 py-3">Deleted</th>
                <th className="px-4 py-3">Track</th>
                <th className="px-4 py-3">Album</th>
                <th className="px-4 py-3">Why</th>
                <th className="px-4 py-3">File</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r, i) => (
                <tr key={`${r.batch}-${r.item_id}-${i}`} className="border-b border-[var(--border-subtle)]/50 last:border-0 align-top">
                  <td className="px-4 py-3 text-[var(--text-muted)] tabular-nums whitespace-nowrap">{new Date(r.at).toLocaleDateString()}</td>
                  <td className="px-4 py-3">
                    <p className="text-[var(--text-primary)] font-medium">{r.title}</p>
                    <p className="text-xs text-[var(--text-muted)]">{r.artist}</p>
                  </td>
                  <td className="px-4 py-3 text-[var(--text-secondary)]">{r.album}</td>
                  <td className="px-4 py-3 text-xs text-[var(--text-muted)] max-w-xs">{r.reason}</td>
                  <td className="px-4 py-3 text-xs text-[var(--text-muted)] max-w-xs break-words">{r.quarantined_to ?? 'No file kept'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
