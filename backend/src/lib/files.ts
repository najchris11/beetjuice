import fs from 'node:fs/promises'
import path from 'node:path'

/** The mounted music share root — used for the safety boundary check on deletes. */
export function musicPath(): string | undefined {
  return process.env.MUSIC_PATH || undefined
}

/**
 * The beets library root — where beets-relative paths are anchored.
 * Falls back to MUSIC_PATH if not set (covers setups where beets stores absolute paths).
 */
export function libraryPath(): string {
  return process.env.BEETS_LIBRARY_PATH || process.env.MUSIC_PATH || ''
}

/**
 * Resolve a path from the beets API to an absolute filesystem path.
 * Beets can return either absolute paths (/music/clean/Artist/...) or
 * relative paths (Artist/album/track.flac) depending on how the library
 * was configured. If relative, we prepend BEETS_LIBRARY_PATH.
 */
export function resolvePath(beetsPath: string): string {
  if (!beetsPath) return beetsPath
  if (beetsPath.startsWith('/')) return beetsPath
  const lib = libraryPath()
  return lib ? `${lib}/${beetsPath}` : beetsPath
}

/** One key per file, however beets wrote its path (relative or absolute, either Unicode form). */
export const fileKey = (beetsPath: string): string => path.resolve(resolvePath(beetsPath)).normalize('NFC')

export const exists = (file: string) => fs.lstat(file).then(() => true, () => false)

/** Move a file, also to another disk. The caller has checked that `to` is free: rename() overwrites silently. */
export async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL)
    await fs.rm(from)
  }
}

/**
 * Replace a file's contents in one step. Works for a root-owned file in a group-writable folder:
 * the new file is beetjuice's (giving it back to the old owner needs root, so EPERM is ignored),
 * keeps the old mode and stays readable by everyone. With `expect`, the file is replaced only if it
 * still holds exactly that, checked just before the rename (another writer may have changed it).
 */
export async function writeAtomic(file: string, text: string, expect?: string): Promise<void> {
  const old = await fs.stat(file)
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.beetjuice-tmp`)
  await fs.writeFile(tmp, text, 'utf8')
  try {
    await fs.chmod(tmp, (old.mode & 0o7777) | 0o044)
    await fs.chown(tmp, old.uid, old.gid).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    })
    if (expect !== undefined && await fs.readFile(file, 'utf8') !== expect) {
      throw new Error(`${file} changed while beetjuice was updating it, so it was left as it is`)
    }
    await fs.rename(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true })
    throw err
  }
}
