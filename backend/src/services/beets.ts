function base() {
  return process.env.BEETS_API_URL ?? 'http://localhost:8337'
}

/** Remove a record from the beets database. Files are never touched. */
export async function beetsDelete(path: string): Promise<void> {
  const res = await fetch(`${base()}${path}`, { method: 'DELETE' })
  if (!res.ok) throw new Error(`beets DELETE ${path} → ${res.status}`)
}
