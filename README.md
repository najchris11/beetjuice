# 🧃 beetjuice

> **This is a personal tool, custom made for one person's server.** It is built around my own mix of Unraid, [beets](https://beets.io/) with its web plugin, [Navidrome](https://www.navidrome.org/), and a private set of scripts called music-apply. I share it as inspiration: borrow ideas or code, or fork it and bend it to your setup. It is not a supported product, and it won't fit another server without changes.

beetjuice is a web page for tidying a beets music library: browse albums, find duplicates, move unwanted copies to quarantine, and match M3U playlists to the library. Importing is left to other tools, such as [beets-flask](https://github.com/pSpitzner/beets-flask).

## ⚠️ Before you run it

- **It moves your files.** Deleting a track moves it out of the library and into a quarantine folder. Exporting a playlist can move unmatched source files into a staging folder. Have a backup.
- **It can write directly to Navidrome's database.** This is off unless `NAVIDROME_DB_PATH` is set, but `.env.example` and the Unraid template both set it.
- **It has no login.** Anyone who can reach the port can delete music. Deletes sent by other websites are refused, but that doesn't replace a login. Keep it on a private network and never expose it to the internet.
- **The published image still deletes files permanently.** `ghcr.io/najchris11/beetjuice:latest` is built from `main`. Until the `quarantine-deletes` branch is merged, that image has no quarantine: a delete erases the files. This README describes the branch, so [build it yourself](#docker) to get what is described here.

## What is generic, what is mine

**Useful to most beets libraries**

- Browsing albums, tracks and library stats
- Duplicate detection
- Quarantine and the deletion log
- M3U import and matching

**Tied to my setup**

| Part | What it assumes | If you're not me |
|---|---|---|
| Ratings and playlist carry-over | Direct writes to Navidrome's database, using the table layout of the version I run | Leave `NAVIDROME_DB_PATH` empty. Deletes still work, but the deleted copy's ratings, plays and playlist spots are not carried over |
| Navidrome library id | Defaults to `7`, the id on my server | Set `NAVIDROME_LIBRARY_ID` to yours |
| music-apply lock and playlist specs | A lock file and a folder of JSON playlists from my private scripts. Both are required while carry-over is on | Turn carry-over off, or remove this from `backend/src/lib/carryover.ts` |
| Deletion log | JSON lines with the same fields as music-apply's own ledger | Harmless: use it as a plain log |
| "Claude's pass" on the Duplicates page | A JSON file from a one-time AI review of my library. Nothing here generates it | Ignore it. Without the file, the view says no pass has been saved |
| User and group | The container runs as `99:100` (Unraid's `nobody:users`), and some fix-it messages assume it | Set `PUID` and `PGID` |
| Folder layout | A clean library inside a bigger music share, with `_playlists` in the library and `_quarantine` and `_import` in the share | Set the paths below. `_playlists` is fixed in the carry-over code |
| beets database | Read directly, and must have a `genres` column. Older beets versions only have `genre` and won't load | Use a recent beets, or change the queries in `backend/src/services/library.ts` |

## Features

### Library

- Album grid with search (artist, album, year, genre), format and genre filters, and sorting by artist, album, year or size
- Tracks without a beets album are grouped by artist and album
- Album pages with format, bitrate, sample rate, duration and size per track
- Covers come from the art embedded in an album's first track. Without it, a gradient is shown
- Select several albums and delete them together
- Stats: albums, tracks, duration, formats and total size (estimated from bitrate and duration)

### Duplicates

- Albums are grouped by MusicBrainz album ID, then by normalized artist and album name, then by similar name (at least 85% alike)
- Copies are compared side by side, and nothing is deleted automatically
- "Not a duplicate" choices are remembered in your browser

### Deleting

- Files move to `QUARANTINE_PATH/<timestamp>-<id>-beetjuice/`, along with any matching `.lrc` file. beetjuice never empties the quarantine
- Every deleted track is added to `DELETION_LOG` and shown on the Deleted page
- There is no restore button: move the files back and import them into beets again
- If beets keeps a track, its files are put back
- If another library entry points at the same file, the delete is refused, because that file is the only copy

### Carry-over (my setup)

With `NAVIDROME_DB_PATH` set, the copy that stays takes over from the deleted one before any file moves:

- **What moves:** the higher rating, the heart, play counts, the last play, and its place in regular playlists. Smart playlists are left alone
- **What is rewritten:** Navidrome's database, playlist files that Navidrome syncs or that sit in `_playlists`, and music-apply's playlist specs
- **When it asks:** if it can't tell which copy stays (several copies, explicit against clean, conflicting IDs), or a track with ratings or playlist spots has no other copy in a duplicate album
- **When it waits:** if music-apply is running (see below)
- **When it refuses:** if Navidrome's database or the specs can't be written

While music-apply holds its lock, deletes go into a queue and run by themselves, oldest first, once it is done. A bar at the top of every page lists them, with a way to cancel. Queued tracks disappear from the other pages right away. If a track has changed by the time its turn comes, it is not deleted; the bar says so, and also shows any question that came up meanwhile. The queue is `queue.json` in the quarantine folder and survives a restart.

Each carry-over keeps a journal in `carryover.json` inside its quarantine folder. If one is left unfinished, every delete is refused and the diagnostics on the Settings page name the file. Compare Navidrome with the journal's `changes`, fix by hand if needed, then set `"state": "done"`.

### Playlists

- Pick an M3U file from the music share, or upload one. Files on the share match better, because beetjuice also reads the tags of the tracks they list
- Tracks match by MusicBrainz recording ID, then by similar title, artist and album. You review the matches before exporting
- Export writes an `.m3u` into the library, sends it to Navidrome's API, or both. An existing `.m3u` of the same name is replaced
- Unmatched tracks whose file is on the share are **moved, not copied**, to `<staging folder>/<playlist name>/`. If the name is taken there, the new file gets a number. Untick them to leave them alone
- Navidrome's address, login and folders are set on the Settings page. They are saved unencrypted in your browser, password included

## Setup

You need the beets web plugin, with writes allowed, and beets' `library.db`. beetjuice reads the database directly and uses the plugin only to remove entries.

```yaml
# beets config.yaml
web:
  host: 0.0.0.0
  port: 8337
  readonly: no
```

The plugin has no login either, so keep it private too.

### Docker

Build the image from this branch:

```bash
git clone -b quarantine-deletes https://github.com/najchris11/beetjuice.git
cd beetjuice
docker build -t beetjuice .
docker run -d --name beetjuice \
  -p 3001:3001 \
  -e BEETS_API_URL=http://your-server:8337 \
  -e BEETS_LIBRARY_PATH=/music/clean \
  -v /mnt/user/music:/music \
  -v /mnt/user/appdata/beets:/beets:ro \
  beetjuice
```

- Set `BEETS_LIBRARY_PATH` to your beets library root inside the container.
- If beets stores absolute paths, mount the music share at the same path as in the beets container.
- This example leaves carry-over off.

Then open Settings and choose **Run Diagnostics**. With carry-over off, "Ratings carry-over" is always listed as an issue.

### Unraid

[`unraid-template.xml`](unraid-template.xml) is the template for my server. It points at the published image (see the warning above) and turns carry-over on. If you don't have music-apply, clear `NAVIDROME_DB_PATH` and remove the Navidrome, playlist specs and lock mounts.

### Carry-over mounts

| Host | Container | Mode |
|---|---|---|
| Navidrome's data folder | `/navidrome` | read-write |
| music-apply's `state/playlists` | `/playlist-specs` | read-write |
| music-apply's `state/apply.lock` | `/apply.lock` | read-only is enough |

Use the same host folder that Navidrome uses, so both share SQLite's locks. beetjuice runs as `99:100`, so give that group write access once, on the host:

```sh
cd /mnt/user/appdata/navidrome
chgrp 100 navidrome.db navidrome.db-wal navidrome.db-shm
chmod g+w navidrome.db navidrome.db-wal navidrome.db-shm

cd /mnt/user/appdata/music-apply/state
chgrp -R 100 playlists
chmod -R g+w playlists
```

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `BEETS_API_URL` | *(set this)* | Address of the beets web plugin |
| `PORT` | `3001` | Port beetjuice listens on |
| `MUSIC_PATH` | `/music` in Docker, otherwise unset | The music share |
| `BEETS_LIBRARY_PATH` | `MUSIC_PATH` | Beets library root. Deletes outside it are refused |
| `BEETS_DB_PATH` | `/beets/library.db` | The beets database, opened read-only |
| `QUARANTINE_PATH` | `MUSIC_PATH/_quarantine` | Where deleted files go |
| `QUARANTINE_HOST_PATH` | `QUARANTINE_PATH` | Name for the quarantine folder in the log, such as its path on the host |
| `DELETION_LOG` | `QUARANTINE_PATH/deleted.jsonl` | Log of deleted tracks |
| `PUID` / `PGID` | `99` / `100` | User and group in Docker |

**Only for my setup**

| Variable | Default | Purpose |
|---|---|---|
| `NAVIDROME_DB_PATH` | *(unset: carry-over off)* | Navidrome's database, such as `/navidrome/navidrome.db` |
| `NAVIDROME_LIBRARY_ID` | `7` | Navidrome library whose root is `BEETS_LIBRARY_PATH` |
| `PLAYLIST_SPECS_PATH` | `/playlist-specs` | music-apply's `state/playlists` folder |
| `MUSIC_APPLY_LOCK` | `/apply.lock` | music-apply's lock file, held during a delete |
| `CLAUDE_PASS_PATH` | `/data/claude-pass.json` | The saved duplicate review |

## Development

Needs Node 22.13 or newer. The tests need 23.6 or newer (or 22.18 and up on Node 22). The Docker image uses Node 24.

```bash
npm install
cp .env.example .env      # then edit it: the paths are container paths
npm run dev:backend       # API on http://localhost:3001
npm run dev:frontend      # in a second terminal: http://localhost:5173, sends /api to the backend
npm test                  # builds the backend, then tests against temporary databases
```

For a local run, set `MUSIC_PATH`, `BEETS_LIBRARY_PATH` and `BEETS_DB_PATH` to real paths, and clear `NAVIDROME_DB_PATH`.

To run the production build, where the backend also serves the web page:

```bash
npm run build
DOTENV_CONFIG_PATH=../.env npm start    # npm start doesn't find the root .env by itself
```

The backend is Express and TypeScript (`backend/`). The frontend is React, Vite and Tailwind (`frontend/`).

<details>
<summary>API routes</summary>

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/albums` | All albums, plus loose tracks grouped under negative ids |
| `GET` | `/api/albums/:id` | One album |
| `GET` | `/api/albums/:id/art` | Cover embedded in the album's first track |
| `GET` | `/api/albums/:id/items` | An album's tracks |
| `POST` | `/api/albums/delete` | Quarantine albums (`ids`) as one batch |
| `GET` | `/api/items` | All tracks, or a text search with `?q=` |
| `GET` | `/api/items/:id` | One track |
| `DELETE` | `/api/items/:id` | Quarantine one track |
| `GET` | `/api/duplicates` | Duplicate album groups |
| `GET` | `/api/claude-pass` | Saved duplicate review, minus settled groups |
| `POST` | `/api/claude-pass/:id/delete` | Quarantine chosen copies (`copies`) of one group |
| `GET` | `/api/queue` | Deletes that wait, need an answer or failed |
| `DELETE` | `/api/queue/:id` | Cancel or dismiss a queued delete |
| `POST` | `/api/queue/:id/retry` | Try it again, with answers if it asked |
| `GET` | `/api/deleted` | Deleted tracks, newest first, up to 500. Search with `?q=` |
| `GET` | `/api/stats` | Counts, size, duration and formats |
| `POST` | `/api/playlists/import` | Match an M3U against the library |
| `POST` | `/api/playlists/export` | Write or send the playlist, and move staged files |
| `GET` | `/api/playlists/dirs` | List folders. `?root=music` starts at `MUSIC_PATH`, `?files=m3u` adds playlists |
| `POST` | `/api/playlists/test-navidrome` | Check a Navidrome login |
| `GET` | `/api/health` | The diagnostics on the Settings page |
| `GET` | `/api/config` | The beets address and music paths in use |

A delete answers `202` with `queued` when it has to wait, and `409` with `code: "carryover"` when it needs you to choose which copy stays.

</details>

<details>
<summary>Claude's pass: adding track identities to an old file</summary>

Deleting from the pass needs a beets path or MusicBrainz recording ID for each saved track, because beets can reuse ids. For a pass saved without them, run this once:

```bash
node scripts/claude-pass-add-ids.mjs /data/claude-pass.json <library snapshot>
```

The snapshot must be the `library.db` the pass was made from, not today's library. The script writes a backup, never replaces a saved path or ID, and skips tracks whose id, title and length don't match the snapshot.

</details>

## License

MIT
