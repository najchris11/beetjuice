# 🧃 beetjuice

A web UI for managing your [beets](https://beets.io/) music library. Browse albums, detect duplicates, compare audio quality, clean up your collection, and import/export M3U playlists — all from the browser.

Built as a companion to [beets-flask](https://github.com/pSpitzworker/beets-flask) (which handles importing). Beetjuice handles the other half: **browsing, duplicate awareness, deletion, and playlist management**.

![React](https://img.shields.io/badge/React_18-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?logo=express&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)

---

## Features

### 📚 Library Browser
- Album grid with cover art (deterministic gradient fallback when art is unavailable)
- Search by artist, album, or year
- Sort by artist, album name, or year (ascending/descending)
- Album detail view with full track listing and per-track metadata

### 🔍 Duplicate Detection
- Three-pass detection: MusicBrainz album ID → normalized name → fuzzy Levenshtein
- Side-by-side quality comparison highlighting differences in format, bitrate, sample rate, bit depth, and track count
- Filter by detection reason with group counts
- Collapsible detailed diff view

### 🗑️ Deletion
- Delete albums or individual tracks with confirmation dialogs
- Files are never erased: they move to `QUARANTINE_PATH/<timestamp>-beetjuice/` with their `.lrc`
- Every deleted track is logged as a JSON line in `DELETION_LOG` and shown on the Deleted page
- If beets doesn't remove a track, its files are put back
- A track whose file another library entry also points at is refused: it looks like a duplicate, but it is the only copy
- Before anything moves, the copy that stays takes over what the deleted copy had in Navidrome: the higher rating, the heart, play counts and last play, and its place in every playlist (no second entry if the keeper is already there). Navidrome-synced `.m3u` files and music-apply's playlist specs are rewritten the same way. If that fails, nothing is deleted; the changes are journaled in `_quarantine/<batch>/carryover.json`
- When it can't tell which copy stays (several copies, explicit against clean) or a track with ratings has no other copy in a duplicate album, the delete asks first
- Deleting from Claude's pass needs each saved track's beets path or MusicBrainz id, so a reused beets id can't be mistaken for the saved track. For a pass saved without them, run once: `node scripts/claude-pass-add-ids.mjs /data/claude-pass.json <library snapshot>`. The database must be the beets library snapshot the pass was made from, not today's library, since beets may have reused ids since. It writes a backup, never overwrites a saved path or MusicBrainz id, and leaves tracks whose id, title and length don't match the snapshot as they were
- Optimistic UI updates with automatic rollback on failure
- Toast notifications for success/error feedback

### 🎵 Playlist Import/Export (M3U)

- Browse your music directory server-side to select an M3U playlist file
- Reads audio file tags directly (ID3, FLAC, Vorbis, etc.) for accurate track matching — works even when the M3U has no EXTINF metadata
- Three-pass matching: MusicBrainz recording ID → weighted fuzzy title/artist/album (Levenshtein)
- Review table with match confidence per track; toggle any track in/out before export
- Export options: write M3U to Navidrome's playlist directory and/or POST via Navidrome API
- Unmatched tracks with a known source file are copied to a configurable staging folder
- Falls back to local file upload when the M3U is not on the server

### 📊 Stats & Settings

- Library overview with album/track counts, total size, duration, and format breakdown
- Navidrome integration settings (URL, credentials, playlist path, staging folder)
- Directory pickers for playlist and staging paths, browsing directly from the music share

---

## Prerequisites

- **Node.js 22.13+**
- A running [beets](https://beets.io/) instance with the **web plugin enabled**:
  ```yaml
  # beets config.yaml
  web:
    host: 0.0.0.0
    port: 8337
    readonly: no    # required for deletion
  ```

---

## Quick Start

### 1. Clone and install

```bash
git clone https://github.com/najchris11/beetjuice.git
cd beetjuice
npm install
```

### 2. Configure

```bash
cp .env.example .env
```

Edit `.env` and set `BEETS_API_URL` to point at your beets web plugin:

```env
BEETS_API_URL=http://192.168.1.x:8337
PORT=3001
```

### 3. Run (development)

In two terminals:

```bash
# Terminal 1 — backend (hot reload via tsx)
npm run dev:backend        # → http://localhost:3001

# Terminal 2 — frontend (Vite dev server, proxies /api to :3001)
npm run dev:frontend       # → http://localhost:5173
```

### 4. Build & run (production)

```bash
npm run build
npm start                  # serves both API and frontend on :3001
```

### Tests

```bash
npm test                   # builds the backend, then runs backend/test/*.test.ts against temporary databases (Node 23.6+)
```

---

## Docker

```bash
docker build -t beetjuice .
docker run -d \
  -e BEETS_API_URL=http://192.168.1.x:8337 \
  -p 3001:3001 \
  beetjuice
```

### Unraid

| Variable        | Default      | Description                       |
|-----------------|--------------|-----------------------------------|
| `BEETS_API_URL` | *(required)* | URL of your beets web plugin      |
| `PORT`          | `3001`       | Port beetjuice listens on         |
| `MUSIC_PATH` | `/music` | Music share inside the container |
| `BEETS_LIBRARY_PATH` | `MUSIC_PATH` | Beets library root, e.g. `/music/clean` |
| `BEETS_DB_PATH` | `/beets/library.db` | Beets database, read directly |
| `QUARANTINE_PATH` | `MUSIC_PATH/_quarantine` | Where deleted files go |
| `CLAUDE_PASS_PATH` | `/data/claude-pass.json` | Saved duplicate review, if there is one |
| `DELETION_LOG` | `QUARANTINE_PATH/deleted.jsonl` | Log of deleted tracks |
| `QUARANTINE_HOST_PATH` | `QUARANTINE_PATH` | Name of the quarantine folder to write in the log |
| `NAVIDROME_DB_PATH` | *(unset = off)* | Navidrome's database, e.g. `/navidrome/navidrome.db`, for carrying ratings and playlists over |
| `NAVIDROME_LIBRARY_ID` | `7` | Navidrome library whose root is `BEETS_LIBRARY_PATH` |
| `PLAYLIST_SPECS_PATH` | `/playlist-specs` | music-apply's `state/playlists` folder |
| `MUSIC_APPLY_LOCK` | `/apply.lock` | music-apply's `state/apply.lock`, held (flock) during a delete so music-apply can't render playlists meanwhile |
| `PUID`          | `99`         | UID (Unraid `nobody`)             |
| `PGID`          | `100`        | GID (Unraid `users`)              |

Mount the music share read-write at `/music`, and the folder holding beets' `library.db` read-only at `/beets`. Deletes go through the beets web plugin.

For carry-over, also mount Navidrome's data folder read-write at `/navidrome` (the same host folder Navidrome uses, so both share SQLite's locks) and music-apply's `state/playlists` read-write at `/playlist-specs`, and its `state/apply.lock` file at `/apply.lock`. While music-apply runs (it holds that lock), deletes are refused after a short wait. beetjuice still runs as 99:100, so once on the host:

```sh
cd /mnt/user/appdata/navidrome && chgrp 100 navidrome.db navidrome.db-wal navidrome.db-shm && chmod g+w navidrome.db navidrome.db-wal navidrome.db-shm
chgrp -R 100 /mnt/user/appdata/music-apply/state/playlists && chmod -R g+w /mnt/user/appdata/music-apply/state/playlists
```

SQLite gives a new `-wal`/`-shm` the database file's mode and group. Both are checked on the health page and at startup; while either is not writable every delete is refused, with that fix in the message.

Each carry-over is journaled in `_quarantine/<batch>/carryover.json` (`pending` → `committed` → `done`). If one is left unfinished (a crash, or an undo or file restore that couldn't be made), every delete is refused and the health page names the file: compare Navidrome with its `changes`, fix by hand if needed, then set `"state": "done"`.

---

## Architecture

```
beetjuice/
├── backend/              # Express + TypeScript
│   └── src/
│       ├── routes/       # albums, items, duplicates, stats
│       ├── services/     # HTTP client for beets web plugin
│       ├── lib/          # duplicate detection logic
│       └── types/        # shared type definitions
├── frontend/             # React + Vite + Tailwind
│   └── src/
│       ├── components/   # Nav, AlbumCard, FormatBadge, etc.
│       ├── pages/        # Library, AlbumDetail, Duplicates, Stats, Settings
│       ├── hooks/        # TanStack Query wrappers + toast system
│       └── types/        # mirrored from backend
├── Dockerfile            # multi-stage (build + runtime)
└── package.json          # npm workspaces root
```

**Single container, two workspaces.** In production, Express serves both `/api/*` routes and the compiled React app as static files. In development, Vite runs separately and proxies `/api` to Express.

---

## API

All routes are prefixed `/api/`.

| Method   | Path                            | Description                                          |
|----------|---------------------------------|------------------------------------------------------|
| `GET`    | `/api/albums`                   | All albums (enriched with metadata)                  |
| `GET`    | `/api/albums/:id`               | Single album by beets ID                             |
| `GET`    | `/api/albums/:id/art`           | Cover art (proxied, avoids CORS)                     |
| `GET`    | `/api/albums/:id/items`         | All tracks for an album                              |
| `POST`   | `/api/albums/delete`            | Remove albums (`ids`), quarantine their files        |
| `GET`    | `/api/items`                    | Search tracks (`?q=query`)                           |
| `GET`    | `/api/items/:id`                | Single track by beets ID                             |
| `DELETE` | `/api/items/:id`                | Remove track, quarantine its file                    |
| `GET`    | `/api/claude-pass`              | Saved one-time duplicate review, minus settled groups |
| `POST`   | `/api/claude-pass/:id/delete`   | Quarantine chosen copies of one group                |
| `GET`    | `/api/deleted`                  | Deleted tracks, newest first (`?q=search`)           |
| `GET`    | `/api/duplicates`               | Albums grouped as duplicate sets                     |
| `GET`    | `/api/stats`                    | Album/track counts                                   |
| `POST`   | `/api/playlists/import`         | Match M3U tracks against the beets library           |
| `POST`   | `/api/playlists/export`         | Write resolved M3U to filesystem or Navidrome        |
| `GET`    | `/api/playlists/dirs`           | Browse dirs; add ?files=m3u to include .m3u files    |
| `POST`   | `/api/playlists/test-navidrome` | Verify Navidrome credentials                         |

---

## Tech Stack

| Layer      | Choice                 | Why                                      |
|------------|------------------------|------------------------------------------|
| Frontend   | React 18 + TypeScript  | Component model, type safety             |
| Build      | Vite                   | Fast HMR, easy proxy config              |
| Styling    | Tailwind CSS v3        | Utility-first, quick iteration           |
| Routing    | React Router v6        | SPA client-side routing                  |
| Data       | TanStack Query v5      | Caching, loading/error states, mutations |
| Backend    | Express + TypeScript   | Thin proxy + duplicate detection logic   |
| Dedup      | fastest-levenshtein    | Fuzzy string matching for duplicates     |
| Runtime    | Node 24 (Alpine)       | Small Docker image, native fetch         |

---

## Known Issues

- **Cover art**: Covers are read from the tracks; albums without embedded art show a generated gradient fallback.

---

## License

MIT
