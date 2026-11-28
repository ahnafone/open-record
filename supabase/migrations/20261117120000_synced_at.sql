-- Server-stamped change cursor for incremental sync pulls.
--
-- `updated_at` is the client's clock: a device that was offline can push an
-- edit dated in the past, and an incremental pull (updated_at >= since) then
-- misses it until the next full pull. `synced_at` is set by the database on
-- every insert and update, so it only moves forward and the app can pull
-- "everything stamped since my cursor".
--
-- The app falls back to updated_at when this column is missing (projects that
-- have not applied this migration keep working).
--
-- Existing rows get the time this migration runs as their stamp, so the first
-- sync after it re-reads every row once (a full pull, harmless).

alter table public.library_items
  add column if not exists synced_at timestamptz not null default now();
alter table public.playlists
  add column if not exists synced_at timestamptz not null default now();
alter table public.import_sessions
  add column if not exists synced_at timestamptz not null default now();

-- Stamps the row on every write. The LWW guards (`*_lww`, BEFORE UPDATE) run
-- first by name order; when they skip a stale update this trigger does not run.
create or replace function public.stamp_synced_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.synced_at := now();
  return new;
end;
$$;

-- Names matter: Postgres fires same-timing triggers in name order, and these
-- must run after the `*_lww` guards (`library_items_lww` < `library_items_synced_at`,
-- and likewise for playlists and import_sessions). Drop-then-create keeps the
-- migration re-runnable.
drop trigger if exists library_items_synced_at on public.library_items;
create trigger library_items_synced_at
  before insert or update on public.library_items
  for each row execute function public.stamp_synced_at();

drop trigger if exists playlists_synced_at on public.playlists;
create trigger playlists_synced_at
  before insert or update on public.playlists
  for each row execute function public.stamp_synced_at();

drop trigger if exists import_sessions_synced_at on public.import_sessions;
create trigger import_sessions_synced_at
  before insert or update on public.import_sessions
  for each row execute function public.stamp_synced_at();

-- Incremental pulls: rows of one user stamped at or after a cursor.
create index if not exists library_items_synced_idx
  on public.library_items (user_id, synced_at);
create index if not exists playlists_synced_idx
  on public.playlists (user_id, synced_at);
create index if not exists import_sessions_synced_idx
  on public.import_sessions (user_id, synced_at);
