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
  album_id: number
  track: number
  disc: number
  year: number
  genre: string
  format: string
  bitrate: number
  samplerate: number
  bitdepth: number
  length: number
  size: number
  path: string
  mb_trackid: string
  mb_albumid: string
}

export interface AlbumSummary extends Album {
  trackCount: number
  totalDuration: number
  primaryFormat: string
  avgBitrate: number
  maxSamplerate: number
  maxBitdepth: number
  formats: string[]
  totalSize: number
}

export interface DuplicateGroup {
  reason: 'mb_albumid' | 'normalized_name' | 'fuzzy'
  copies: AlbumSummary[]
}

export interface Stats {
  items: number
  albums: number
  totalSize?: number
  totalDuration?: number
  formatCounts?: Record<string, number>
}

export interface DeletedRow {
  batch: string
  at: string
  reason?: string | null
  item_id?: number
  artist?: string
  title?: string
  album?: string
  quarantined_to?: string | null
}

export interface DeletedList {
  total: number
  matching: number
  rows: DeletedRow[]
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

/** A track as the server describes it when asking which copy keeps its ratings and playlist spots. */
export interface CarryBrief {
  id: number
  title: string
  artist: string
  album: string
  format: string
  length: number
  explicit: string | null
  /** beets path, so two otherwise identical copies can be told apart */
  path: string
}

/** HTTP 409 from a delete: some tracks need the user's answer before they go. */
export interface Carryover {
  code: 'carryover'
  error: string
  needsKeeper: { item: CarryBrief; candidates: CarryBrief[] }[]
  unmatched: CarryBrief[]
}

/** A delete waiting for music-apply, or one that stopped and needs the user. */
export interface QueuedDelete {
  id: string
  at: string
  label: string
  state: 'waiting' | 'question' | 'failed'
  error?: string
  conflict?: Carryover
  tracks: number
}

export interface DeleteResult {
  ok: boolean
  quarantined: number
  /** Tracks put in the queue instead of deleted now. */
  queued: number
}

/**
 * Sent back with the delete. A null keeper deletes the track without carrying anything over;
 * allowUnmatched lists the tracks with no other copy the user saw and agreed to lose.
 */
export interface CarryAnswer {
  keepers: Record<number, number | null>
  allowUnmatched: number[]
}
