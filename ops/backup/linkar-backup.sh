#!/bin/sh
# Makes one encrypted copy of the live database, then deletes copies that are
# too old. Meant for the server, as /usr/local/sbin/linkar-backup, started every
# night by linkar-backup.timer. How to install it: docs/owner-setup.md, "Backups".
#
# The server has only the public key: a copy opens only with the private key,
# which stays off the server. restore-test.sh proves that a copy is usable.
#
# Settings, in /etc/linkar-backup (root only):
#   database.conf    host, port, dbname, user and password of the database's
#                    session pooler, under the heading [linkar]
#   public-key.asc   the public key
#   ping-url         optional: an address to open after a good copy, so that an
#                    uptime service can raise the alarm when one is missing
set -eu
umask 077

config=${LINKAR_BACKUP_CONFIG:-/etc/linkar-backup}
folder=${LINKAR_BACKUP_DIR:-/var/backups/linkar}
# Fourteen daily copies at most. The privacy policy promises that deleted data
# is gone within thirty days, and closing a workspace takes seven of them.
keep_days=14

fail() {
  echo "linkar-backup: $*" >&2
  exit 1
}

for file in database.conf public-key.asc; do
  [ -s "$config/$file" ] || fail "$config/$file is missing or empty"
done
mkdir -p "$folder"

today=$(date -u +%Y%m%d)
copy="$folder/linkar-$today.dump.gpg"
work=$(mktemp -d "$folder/.work.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

bytes() { wc -c < "$1" | tr -d ' '; }

last_size=0
for file in "$folder"/linkar-*.dump.gpg; do
  [ ! -f "$file" ] || last_size=$(bytes "$file")
done

# The app's tables and the sign-in accounts, without anyone's open sessions. A
# pipe reports only its last command, so a failed dump leaves a marker behind.
{
  PGSERVICEFILE="$config/database.conf" pg_dump --dbname=service=linkar \
    --format=custom --schema=public --schema=auth \
    --exclude-table-data='auth.(sessions|refresh_tokens|one_time_tokens|flow_state)' ||
    : > "$work/dump-failed"
} | gpg --homedir "$work" --batch --no-tty --quiet --trust-model always \
  --compress-algo none --recipient-file "$config/public-key.asc" \
  --output "$work/copy" --encrypt
[ ! -e "$work/dump-failed" ] || fail "the database could not be read; no copy was made"

mv "$work/copy" "$copy"
size=$(bytes "$copy")
if [ "$((size * 2))" -lt "$last_size" ]; then
  fail "the new copy is less than half the size of the last one; no old copy was deleted. Check that nothing is missing from the database"
fi

cutoff=$(($(date -u +%s) - keep_days * 86400))
oldest=$(date -u -d "@$cutoff" +%Y%m%d 2>/dev/null || date -u -r "$cutoff" +%Y%m%d)
for file in "$folder"/linkar-*.dump.gpg; do
  day=${file##*/linkar-}
  day=${day%.dump.gpg}
  case "$day" in ''|*[!0-9]*) continue ;; esac
  [ "$day" -gt "$oldest" ] || rm -f "$file"
done

echo "linkar-backup: made $copy ($size bytes)"
if [ -s "$config/ping-url" ]; then
  curl --fail --silent --show-error --max-time 10 --retry 3 --output /dev/null "$(cat "$config/ping-url")" ||
    fail "the copy is fine, but the uptime service could not be told"
fi
