import { useEffect, useRef } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { Album, AlbumSummary, CarryAnswer, ClaudePass, DeletedList, DeleteResult, Item, DuplicateGroup, QueuedDelete, Stats } from '../types/beets.ts'
import type { MatchResult, ExportRequest, ExportResult } from '../types/playlists.ts'

/** Keeps the status and JSON body, so a 409 carry-over question can be answered. */
export class ApiError extends Error {
  constructor(message: string, public status: number, public body: unknown) {
    super(message)
  }
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(path, options)
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let message = `${options?.method ?? 'GET'} ${path} → ${res.status}`
    let body: unknown
    try {
      body = JSON.parse(text)
      if ((body as { error?: string }).error) message = (body as { error: string }).error
    } catch { /* use default message */ }
    throw new ApiError(message, res.status, body)
  }
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

export function useAlbums() {
  return useQuery<AlbumSummary[]>({
    queryKey: ['albums'],
    queryFn: () => apiFetch('/api/albums'),
  })
}

export function useAlbum(id: number) {
  return useQuery<Album>({
    queryKey: ['albums', id],
    queryFn: () => apiFetch(`/api/albums/${id}`),
  })
}

export function useAlbumItems(id: number) {
  return useQuery<Item[]>({
    queryKey: ['albums', id, 'items'],
    queryFn: () => apiFetch(`/api/albums/${id}/items`),
  })
}

export function useDuplicates() {
  return useQuery<DuplicateGroup[]>({
    queryKey: ['duplicates'],
    queryFn: () => apiFetch('/api/duplicates'),
  })
}

export function useStats() {
  return useQuery<Stats>({
    queryKey: ['stats'],
    queryFn: () => apiFetch('/api/stats'),
  })
}

export function useDeleted(q: string) {
  return useQuery<DeletedList>({
    queryKey: ['deleted', q],
    queryFn: () => apiFetch(`/api/deleted?q=${encodeURIComponent(q)}`),
    placeholderData: prev => prev,
  })
}

export function useClaudePass() {
  return useQuery<ClaudePass>({
    queryKey: ['claude-pass'],
    queryFn: () => apiFetch('/api/claude-pass'),
  })
}

/** Deletes that wait or need the user. The pages are refreshed whenever one is done, cancelled or stops. */
export function useQueue() {
  const qc = useQueryClient()
  const query = useQuery<QueuedDelete[]>({
    queryKey: ['queue'],
    queryFn: () => apiFetch('/api/queue'),
    refetchInterval: q => (q.state.data?.length ? 4000 : 30_000),
  })
  const stamp = query.data?.map(j => `${j.id}:${j.state}`).join(',')
  const last = useRef(stamp)
  useEffect(() => {
    if (last.current !== undefined && last.current !== stamp) {
      for (const key of ['claude-pass', 'albums', 'duplicates', 'stats', 'deleted']) qc.invalidateQueries({ queryKey: [key] })
    }
    last.current = stamp
  }, [stamp, qc])
  return query
}

/** Cancel or dismiss a queued delete, or (with `retry`) try it again with these answers. */
export function useQueueAction() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, retry }: { id: string; retry?: Partial<CarryAnswer> }) => retry
      ? apiFetch(`/api/queue/${id}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(retry) })
      : apiFetch(`/api/queue/${id}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['queue'] }),
  })
}

export function useDeleteClaudeCopies() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, copies, carry }: { id: string; copies: number[]; carry?: CarryAnswer }) =>
      apiFetch<DeleteResult & { removed: number }>(`/api/claude-pass/${encodeURIComponent(id)}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ copies, ...carry }),
      }),
    onSettled: () => {
      for (const key of ['claude-pass', 'albums', 'duplicates', 'stats', 'deleted', 'queue']) qc.invalidateQueries({ queryKey: [key] })
    },
  })
}

/**
 * Deletes albums as one batch. `group`: the other albums the Duplicates page shows with them, so the
 * server knows these have other copies even when no track matches one.
 */
export function useDeleteAlbums() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ ids, group, carry }: { ids: number[]; group?: number[]; carry?: CarryAnswer }) =>
      apiFetch<DeleteResult>('/api/albums/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, group, ...carry }),
      }),
    onMutate: async ({ ids }) => {
      await qc.cancelQueries({ queryKey: ['albums'] })
      await qc.cancelQueries({ queryKey: ['duplicates'] })
      // Snapshot for rollback, then drop the albums from the caches
      const prevAlbums = qc.getQueryData<AlbumSummary[]>(['albums'])
      const prevDuplicates = qc.getQueryData<DuplicateGroup[]>(['duplicates'])
      const idSet = new Set(ids)
      if (prevAlbums) {
        qc.setQueryData<AlbumSummary[]>(['albums'], prevAlbums.filter(a => !idSet.has(a.id)))
      }
      if (prevDuplicates) {
        qc.setQueryData<DuplicateGroup[]>(['duplicates'],
          prevDuplicates
            .map(g => ({ ...g, copies: g.copies.filter(c => !idSet.has(c.id)) }))
            .filter(g => g.copies.length >= 2)
        )
      }
      return { prevAlbums, prevDuplicates }
    },
    onError: (_err, _vars, context) => {
      // Roll back on failure, including a carry-over question (409)
      if (context?.prevAlbums) qc.setQueryData(['albums'], context.prevAlbums)
      if (context?.prevDuplicates) qc.setQueryData(['duplicates'], context.prevDuplicates)
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['albums'] })
      qc.invalidateQueries({ queryKey: ['duplicates'] })
      qc.invalidateQueries({ queryKey: ['stats'] })
      qc.invalidateQueries({ queryKey: ['deleted'] })
      qc.invalidateQueries({ queryKey: ['queue'] })
    },
  })
}

export function useImportPlaylist() {
  return useMutation({
    mutationFn: async (input: File | { filePath: string }) => {
      if (input instanceof File) {
        const content = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = e => resolve(e.target?.result as string)
          reader.onerror = reject
          reader.readAsText(input, 'utf-8')
        })
        return apiFetch<MatchResult[]>('/api/playlists/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, filename: input.name }),
        })
      }
      return apiFetch<MatchResult[]>('/api/playlists/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: input.filePath }),
      })
    },
  })
}

export function useExportPlaylist() {
  return useMutation({
    mutationFn: (req: ExportRequest) =>
      apiFetch<ExportResult>('/api/playlists/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
      }),
  })
}

export function useTestNavidrome() {
  return useMutation({
    mutationFn: ({ url, username, password }: { url: string; username: string; password: string }) =>
      apiFetch<{ ok: boolean; message: string }>('/api/playlists/test-navidrome', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, username, password }),
      }),
  })
}

export function useDeleteItem() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, carry }: { id: number; carry?: CarryAnswer }) => apiFetch<DeleteResult>(`/api/items/${id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(carry ?? {}),
    }),
    onMutate: async ({ id: deletedId }) => {
      // Find which album this item belongs to and optimistically remove it from the items cache
      const allQueries = qc.getQueriesData<Item[]>({ queryKey: ['albums'] })
      const snapshot = new Map<string, Item[]>()
      for (const [key, data] of allQueries) {
        if (Array.isArray(data) && key.length === 3 && key[2] === 'items') {
          const albumId = key[1] as number
          snapshot.set(JSON.stringify(key), data)
          qc.setQueryData<Item[]>(['albums', albumId, 'items'], data.filter(i => i.id !== deletedId))
        }
      }
      return { snapshot }
    },
    onError: (_err, _id, context) => {
      // Roll back
      if (context?.snapshot) {
        for (const [keyStr, data] of context.snapshot) {
          qc.setQueryData(JSON.parse(keyStr), data)
        }
      }
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['albums'] })
      qc.invalidateQueries({ queryKey: ['stats'] })
      qc.invalidateQueries({ queryKey: ['deleted'] })
      qc.invalidateQueries({ queryKey: ['queue'] })
    },
  })
}
