/**
 * Account sync schema for the server's own Postgres (DATABASE_URL). A port of
 * the Supabase tables in supabase/migrations/*.sql with the same table and
 * column names, so the client's row mappers can be reused. Differences:
 *
 * - No row-level security and no foreign key to auth.users: the server scopes
 *   every query by the verified JWT `sub` (user_id), never by a body field.
 * - No triggers and no RPCs: last-write-wins, additive counts and the caps are
 *   implemented in the store (services/sync-store-pg.ts), the same rules.
 * - Internal keys stay (playlist_tracks -> playlists, cascade on delete).
 *
 * Migrations are plain SQL strings embedded in the bundle (no file reads at
 * runtime). Append new entries; never edit an applied one.
 */
export interface Migration {
  /** Unique, ordered id; recorded in schema_migrations. */
  id: string;
  sql: string;
}

const SYNC_SCHEMA = `
create table if not exists library_items (
  user_id uuid not null,
  track_id text not null check (char_length(track_id) between 1 and 512),
  provider_id text check (char_length(provider_id) between 1 and 64),
  title text check (char_length(title) <= 500),
  artist text check (char_length(artist) <= 500),
  album text check (char_length(album) <= 500),
  year integer check (year between 0 and 9999),
  genre text check (char_length(genre) <= 100),
  duration_sec integer check (duration_sec >= 0),
  art_url text check (char_length(art_url) <= 2048),
  isrc text check (char_length(isrc) <= 32),
  spotify_id text check (char_length(spotify_id) <= 64),
  source_site text check (char_length(source_site) <= 64),
  source_url text check (char_length(source_url) <= 4096),
  source_id text check (char_length(source_id) <= 512),
  saved boolean not null default false,
  saved_at timestamptz,
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, track_id),
  check (deleted_at is not null or (provider_id is not null and title is not null and artist is not null))
);
create index if not exists library_items_updated_idx on library_items (user_id, updated_at);

create table if not exists playlists (
  user_id uuid not null,
  id text not null check (char_length(id) between 1 and 128),
  name text not null check (char_length(name) between 1 and 200),
  visibility text not null default 'private' check (visibility in ('private', 'public')),
  auto_download boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id)
);
create index if not exists playlists_updated_idx on playlists (user_id, updated_at);

create table if not exists playlist_tracks (
  user_id uuid not null,
  playlist_id text not null,
  position integer not null check (position >= 0),
  track_id text not null check (char_length(track_id) between 1 and 512),
  added_at timestamptz,
  primary key (user_id, playlist_id, position),
  foreign key (user_id, playlist_id) references playlists (user_id, id) on delete cascade
);

create table if not exists import_sessions (
  user_id uuid not null,
  id text not null check (char_length(id) between 1 and 128),
  kind text check (kind in ('files', 'spotify', 'youtube')),
  label text check (char_length(label) between 1 and 300),
  created_at timestamptz not null default now(),
  added integer not null default 0 check (added >= 0),
  skipped integer not null default 0 check (skipped >= 0),
  failed integer not null default 0 check (failed >= 0),
  track_ids text[] not null default '{}'::text[] check (cardinality(track_ids) <= 10000),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, id),
  check (deleted_at is not null or (kind is not null and label is not null))
);
create index if not exists import_sessions_updated_idx on import_sessions (user_id, updated_at);

create table if not exists play_counts (
  user_id uuid not null,
  track_id text not null check (
    char_length(track_id) between 1 and 512 and track_id not like 'local:%'
  ),
  count bigint not null default 0 check (count >= 0),
  first_played_at timestamptz not null default now(),
  last_played_at timestamptz not null default now(),
  provider_id text check (char_length(provider_id) between 1 and 64),
  title text check (char_length(title) <= 500),
  artist text check (char_length(artist) <= 500),
  album text check (char_length(album) <= 500),
  year integer check (year between 0 and 9999),
  genre text check (char_length(genre) <= 100),
  duration_sec integer check (duration_sec >= 0),
  art_url text check (char_length(art_url) <= 2048),
  isrc text check (char_length(isrc) <= 32),
  spotify_id text check (char_length(spotify_id) <= 64),
  source_site text check (char_length(source_site) <= 64),
  source_url text check (char_length(source_url) <= 4096),
  source_id text check (char_length(source_id) <= 512),
  updated_at timestamptz not null default now(),
  primary key (user_id, track_id)
);
create index if not exists play_counts_updated_idx on play_counts (user_id, updated_at);
create index if not exists play_counts_recent_idx on play_counts (user_id, last_played_at desc);

create table if not exists stack_entries (
  user_id uuid not null,
  entry_id text not null check (char_length(entry_id) between 1 and 64),
  position integer not null check (position between 0 and 2000000000),
  track jsonb not null check (jsonb_typeof(track) = 'object' and pg_column_size(track) <= 8192),
  created_at timestamptz not null default now(),
  primary key (user_id, entry_id)
);
create index if not exists stack_entries_position_idx on stack_entries (user_id, position);

create table if not exists recent_exclusions (
  user_id uuid not null,
  track_id text not null check (
    char_length(track_id) between 1 and 512 and track_id not like 'local:%'
  ),
  excluded_at timestamptz not null,
  primary key (user_id, track_id)
);
create index if not exists recent_exclusions_recent_idx on recent_exclusions (user_id, excluded_at);
`;

/**
 * Server-stamped pull cursor. updated_at is the client clock (last-write-wins
 * only); synced_at is the server clock, set on every write, and the /sync/pull
 * and /sync/exclusions cursors filter on it. Existing rows get the migration time.
 * playlist_tracks has no stamp: its rows follow their playlist's synced_at.
 * The updated_at indexes were only for the old pull and are dropped.
 */
const SYNC_CURSOR = `
alter table library_items add column if not exists synced_at timestamptz not null default now();
alter table playlists add column if not exists synced_at timestamptz not null default now();
alter table import_sessions add column if not exists synced_at timestamptz not null default now();
alter table recent_exclusions add column if not exists synced_at timestamptz not null default now();

create index if not exists library_items_synced_idx on library_items (user_id, synced_at);
create index if not exists playlists_synced_idx on playlists (user_id, synced_at);
create index if not exists import_sessions_synced_idx on import_sessions (user_id, synced_at);
create index if not exists recent_exclusions_synced_idx on recent_exclusions (user_id, synced_at);

drop index if exists library_items_updated_idx;
drop index if exists playlists_updated_idx;
drop index if exists import_sessions_updated_idx;
`;

export const SYNC_MIGRATIONS: readonly Migration[] = [
  { id: '0001_sync_schema', sql: SYNC_SCHEMA },
  { id: '0002_sync_cursor', sql: SYNC_CURSOR },
];
