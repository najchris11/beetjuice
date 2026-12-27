-- Navidrome 0.65.0 tables beetjuice's carry-over touches. media_file is dumped from the real database
-- (its last index statement was cut off in the dump and is left out); the others follow the real columns.
CREATE TABLE library (id integer primary key, name text, path text);
INSERT INTO library VALUES (7, 'New Lib', '/music/clean');
CREATE TABLE "media_file"
(
    id                      varchar(255)                         not null
        primary key,
    path                    varchar(255)           default ''    not null,
    title                   varchar(255)           default ''    not null,
    album                   varchar(255)           default ''    not null,
    artist                  varchar(255)           default ''    not null,
    artist_id               varchar(255)           default ''    not null,
    album_artist            varchar(255)           default ''    not null,
    album_id                varchar(255)           default ''    not null,
    has_cover_art           bool                   default FALSE not null,
    track_number            integer                default 0     not null,
    disc_number             integer                default 0     not null,
    year                    integer                default 0     not null,
    size                    integer                default 0     not null,
    suffix                  varchar(255)           default ''    not null,
    duration                real                   default 0     not null,
    bit_rate                integer                default 0     not null,
    genre                   varchar(255)           default ''    not null,
    compilation             bool                   default FALSE not null,
    created_at              datetime,
    updated_at              datetime,
    full_text               varchar(255)           default '',
    album_artist_id         varchar(255)           default '',
    date                    varchar(255)           default ''    not null,
    original_year           int                    default 0     not null,
    original_date           varchar(255)           default ''    not null,
    release_year            int                    default 0     not null,
    release_date            varchar(255)           default ''    not null,
    order_album_name        varchar collate NOCASE default ''    not null,
    order_album_artist_name varchar collate NOCASE default ''    not null,
    order_artist_name       varchar collate NOCASE default ''    not null,
    sort_album_name         varchar collate NOCASE default ''    not null,
    sort_artist_name        varchar collate NOCASE default ''    not null,
    sort_album_artist_name  varchar collate NOCASE default ''    not null,
    sort_title              varchar collate NOCASE default ''    not null,
    disc_subtitle           varchar                default ''    not null,
    catalog_num             varchar                default ''    not null,
    comment                 varchar                default ''    not null,
    order_title             varchar collate NOCASE default ''    not null,
    mbz_recording_id        varchar                default ''    not null,
    mbz_album_id            varchar                default ''    not null,
    mbz_artist_id           varchar                default ''    not null,
    mbz_album_artist_id     varchar                default ''    not null,
    mbz_album_type          varchar                default ''    not null,
    mbz_album_comment       varchar                default ''    not null,
    mbz_release_track_id    varchar                default ''    not null,
    channels                integer                default 0     not null,
    lyrics                  jsonb                  default '[]'  not null,
    sample_rate             integer                default 0     not null,
    library_id              integer                default 1     not null
        references library
            on delete cascade
, folder_id varchar default '' not null, pid varchar default '' not null, missing boolean default false not null, mbz_release_group_id varchar default '' not null, tags jsonb default '{}' not null, participants jsonb default '{}' not null, explicit_status varchar default '' not null, birth_time datetime default current_timestamp not null, rg_album_gain real, rg_album_peak real, rg_track_gain real, rg_track_peak real, average_rating REAL NOT NULL DEFAULT 0, search_participants TEXT NOT NULL DEFAULT '', search_normalized TEXT NOT NULL DEFAULT '', codec VARCHAR(255) DEFAULT '' NOT NULL, probe_data TEXT DEFAULT '' NOT NULL, bpm integer, bit_depth integer);
CREATE INDEX media_file_album_id
    on media_file (album_id);
CREATE INDEX media_file_artist_album_id
    on media_file (album_artist_id);
CREATE INDEX media_file_artist_id
    on media_file (artist_id);
CREATE INDEX media_file_channels
    on media_file (channels);
CREATE INDEX media_file_duration
    on media_file (duration);
CREATE INDEX media_file_genre
    on media_file (genre);
CREATE INDEX media_file_mbz_track_id
    on media_file (mbz_recording_id);
CREATE INDEX media_file_order_title
    on media_file (order_title);
CREATE INDEX media_file_path
    on media_file (path);
CREATE INDEX media_file_path_nocase
    on media_file (path collate NOCASE);
CREATE INDEX media_file_sample_rate
    on media_file (sample_rate);
CREATE INDEX media_file_title
    on media_file (title);
CREATE TABLE annotation (user_id varchar(255) default '' not null, item_id varchar(255) default '' not null,
  item_type varchar(255) default '' not null, play_count integer default 0, play_date datetime, rating integer default 0,
  starred bool default FALSE not null, starred_at datetime, rated_at datetime, unique (user_id, item_id, item_type));
CREATE TABLE playlist (id varchar(255) not null primary key, name varchar(255) default '' not null, comment varchar(255) default '' not null,
  duration real default 0 not null, song_count integer default 0 not null, public bool default FALSE not null, created_at datetime,
  updated_at datetime, path string default '' not null, sync bool default false not null, rules varchar, evaluated_at datetime,
  owner_id varchar(255) default '' not null, size integer default 0 not null);
CREATE TABLE playlist_tracks (id integer default 0 not null, playlist_id varchar(255) not null, media_file_id varchar(255) not null,
  unique (playlist_id, id));
