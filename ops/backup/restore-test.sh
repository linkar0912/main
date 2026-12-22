#!/bin/sh
# Proves that a backup copy can be used: opens it, loads it into a throwaway
# database on this computer and counts the rows. Nothing leaves the computer,
# and everything is deleted at the end.
#
#   sh ops/backup/restore-test.sh linkar-20261223.dump.gpg
#
# For the computer that has the private key, never for the server. It needs
# GnuPG and PostgreSQL 17 (on a Mac: brew install gnupg postgresql@17).
set -eu
umask 077

copy=${1:-}
if [ ! -s "$copy" ]; then
  echo "usage: sh ops/backup/restore-test.sh <copy>.dump.gpg" >&2
  exit 64
fi

for dir in /usr/lib/postgresql/17/bin /usr/local/opt/postgresql@17/bin /opt/homebrew/opt/postgresql@17/bin; do
  [ ! -x "$dir/initdb" ] || PATH="$dir:$PATH"
done

work=$(mktemp -d "${TMPDIR:-/tmp}/linkar-restore.XXXXXX")
cleanup() {
  pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || :
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Reachable only through a socket in this folder, not over the network.
initdb -D "$work/data" -U postgres -A trust -E UTF8 --no-sync >/dev/null
pg_ctl -D "$work/data" -l "$work/log" -w -o "-k $work -c listen_addresses=''" start >/dev/null
unset PGSERVICE PGSERVICEFILE PGPORT PGPASSWORD PGHOSTADDR
export PGHOST="$work" PGUSER=postgres PGDATABASE=postgres

# Lets GnuPG ask for the key's passphrase in this window.
if tty -s; then GPG_TTY=$(tty); export GPG_TTY; fi
if ! gpg --quiet --output "$work/copy" --decrypt "$copy"; then
  echo "This copy could NOT be opened." >&2
  exit 1
fi
restore() {
  pg_restore --no-owner --no-privileges --dbname=postgres "$@" "$work/copy"
}

# The app's tables must load without a single error.
if ! restore --schema=public --exit-on-error; then
  echo "This copy could NOT be restored." >&2
  exit 1
fi
# The accounts need parts that only Supabase has, so here only the rows matter.
psql -qX -c 'create schema if not exists auth'
restore --schema=auth 2> "$work/auth-notes" || :

echo "Rows per table:"
psql -XqAt -F '  ' <<'SQL'
select format('select count(*), %L from %I.%I', schemaname || '.' || tablename, schemaname, tablename)
from pg_tables where schemaname in ('public', 'auth') order by schemaname, tablename \gexec
SQL

accounts=$(psql -XqAt -c 'select count(*) from auth.users' 2>/dev/null || echo 0)
workspaces=$(psql -XqAt -c 'select count(*) from public."Workspace"' 2>/dev/null || echo 0)
if [ "$accounts" -eq 0 ] || [ "$workspaces" -eq 0 ]; then
  echo "The copy opened, but it holds $workspaces workspaces and $accounts accounts. Something is missing." >&2
  sed 's/^/  /' "$work/auth-notes" >&2
  exit 1
fi
echo "This copy can be restored: $workspaces workspaces, $accounts accounts."
