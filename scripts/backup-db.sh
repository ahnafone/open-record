#!/usr/bin/env bash
# Dumps the open-record-db container to a gzipped SQL file in a local folder,
# then prunes old dumps. Only files named exactly
# open-record-YYYYmmdd-HHMMSS.sql.gz inside BACKUP_DIR are ever deleted.
#
# A dump is only kept when pg_dump's end-of-dump marker is present, so a
# truncated dump (lost connection, killed container) is never published.
#
# Usage: scripts/backup-db.sh
# Env (all optional):
#   BACKUP_DIR  destination folder        (default: $HOME/backups/open-record)
#   KEEP        newest dumps to keep      (default: 14)
#   CONTAINER   container name            (default: open-record-db)
#   DB_USER     postgres role             (default: open_record)
#   DB_NAME     database name             (default: open-record-db)
set -euo pipefail

CONTAINER="${CONTAINER:-open-record-db}"
DB_USER="${DB_USER:-open_record}"
DB_NAME="${DB_NAME:-open-record-db}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups/open-record}"
KEEP="${KEEP:-14}"

# pg_dump writes this as its last line when it finishes normally.
DUMP_END_MARKER='PostgreSQL database dump complete'
DUMP_NAME_RE='^open-record-[0-9]{8}-[0-9]{6}\.sql\.gz$'

die() {
  echo "backup-db: $*" >&2
  exit 1
}

[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || die "KEEP must be a positive integer, got '$KEEP'"

if ! docker inspect --format '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx true; then
  die "container '$CONTAINER' is not running (start it with: npm run db:up)"
fi

mkdir -p -m 700 -- "$BACKUP_DIR"
chmod 700 -- "$BACKUP_DIR"

# Remove temp files left behind by a killed run (older than a day). Current
# runs create fresh temp files, so they are never touched here.
find "$BACKUP_DIR" -maxdepth 1 -type f -name '.open-record-*' -mmin +1440 -delete

stamp="$(date +%Y%m%d-%H%M%S)"
final="$BACKUP_DIR/open-record-$stamp.sql.gz"

# Hidden temp files: a failed or interrupted run never leaves a partial
# open-record-*.sql.gz behind. mktemp creates them with mode 600.
raw="$(mktemp "$BACKUP_DIR/.open-record-raw-XXXXXX")"
gz="$(mktemp "$BACKUP_DIR/.open-record-gz-XXXXXX")"
trap 'rm -f -- "$raw" "$gz"' EXIT

docker exec "$CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" > "$raw" \
  || die "pg_dump failed; keeping existing backups"

grep -qF -- "$DUMP_END_MARKER" "$raw" \
  || die "dump is incomplete (missing '$DUMP_END_MARKER'); keeping existing backups"

gzip -c -- "$raw" > "$gz"
gzip -t -- "$gz"
[[ -s "$gz" ]] || die "compressed dump is empty; keeping existing backups"

mv -f -- "$gz" "$final"
echo "backup-db: wrote $final ($(du -h -- "$final" | cut -f1))"

# Prune: only exact dump names, newest first (timestamped names sort correctly).
# Keep the first KEEP entries and delete the rest.
mapfile -t dumps < <(
  find "$BACKUP_DIR" -maxdepth 1 -type f -printf '%f\n' \
    | { grep -E -- "$DUMP_NAME_RE" || true; } \
    | sort -r
)
removed=0
for ((i = KEEP; i < ${#dumps[@]}; i++)); do
  rm -f -- "$BACKUP_DIR/${dumps[i]}"
  removed=$((removed + 1))
done
echo "backup-db: kept ${KEEP} newest, removed ${removed} older dump(s)"
