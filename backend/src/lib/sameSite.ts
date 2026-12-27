import type { NextFunction, Request, Response } from 'express'

/**
 * beetjuice has no login, so a page on another site could otherwise make a visitor's browser delete music.
 * Changes are only accepted from beetjuice's own page, or from clients that aren't browsers.
 */
export function sameSiteOnly(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || allowed(req.headers)) next()
  else res.status(403).json({ error: 'Refused: this request came from another website.' })
}

export function allowed(headers: Request['headers']): boolean {
  const site = headers['sec-fetch-site'] // browsers send it over HTTPS and localhost only
  if (site !== undefined) return site === 'same-origin' || site === 'none'
  if (headers.origin === undefined) return true
  try {
    return new URL(headers.origin).host === headers.host
  } catch {
    return false // "null": a sandboxed page or a local file
  }
}
