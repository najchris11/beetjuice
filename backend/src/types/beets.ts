export interface Album {
  id: number
  album: string
  albumartist: string
  year: number
  genre: string
  mb_albumid: string
  label?: string
  albumtype?: string
  media?: string
  disctotal?: number
}

export interface Item {
  id: number
  title: string
  artist: string
  albumartist: string
  album: string
  album_id: number | null
  track: number
  disc: number
  year: number
  genre: string
  format: string
  bitrate: number
  samplerate: number
  bitdepth: number
  length: number
  size: number                // bytes
  path: string
  mb_trackid: string
  mb_albumid: string
  isrc?: string
  label?: string
  albumtype?: string
  media?: string
  channels?: number
}

export interface AlbumSummary extends Album {
  trackCount: number
  totalDuration: number        // seconds
  primaryFormat: string        // most common format e.g. "FLAC"
  avgBitrate: number           // average bitrate in bps
  maxSamplerate: number        // Hz
  maxBitdepth: number
  formats: string[]            // unique formats in this album
  totalSize: number            // bytes
}

export interface DuplicateGroup {
  reason: 'mb_albumid' | 'normalized_name' | 'fuzzy'
  copies: AlbumSummary[]
}

export interface Stats {
  items: number
  albums: number
  totalSize?: number              // bytes across all albums
  totalDuration?: number          // seconds across all albums
  formatCounts?: Record<string, number>  // format → track count
}

export interface ClaudeCopy {
  /** Position in the saved group; stays the same when other copies are deleted. */
  index: number
  keep: boolean
  albumId: number
  itemIds: number[]
  title: string
  artist: string
  album: string
  formats: string[]
  bitrate: number
  samplerate: number
  bitdepth: number
  duration: number
  /** Navidrome stars and playlists as they were when the pass ran. */
  rating: number
  playlists: string[]
  /** Every track was matched by its saved path or MusicBrainz id, not only by title and length. */
  stable: boolean
}

export interface ClaudeGroup {
  id: string
  kind: 'song' | 'album'
  confidence: 'sure' | 'likely'
  reason: string
  copies: ClaudeCopy[]
}

export interface ClaudePass {
  at: string | null
  groups: ClaudeGroup[]
}
