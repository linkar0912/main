#!/bin/sh
# Runs linkar-backup.sh and restore-test.sh for real: a throwaway PostgreSQL
# plays the live database, GnuPG encrypts, and the copy is restored and counted.
# Also: which old copies go, and that a failed or suspiciously small copy
# deletes nothing and never tells the uptime service that all is well.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
for dir in /usr/lib/postgresql/*/bin /opt/homebrew/opt/postgresql@17/bin; do
  [ ! -x "$dir/initdb" ] || PATH="$dir:$PATH"
done
for tool in gpg initdb pg_dump psql; do
  command -v "$tool" >/dev/null || { echo "$tool is required" >&2; exit 1; }
done

test_dir=$(mktemp -d "${TMPDIR:-/tmp}/lb.XXXXXX")
cleanup() {
  pg_ctl -D "$test_dir/data" -m immediate stop >/dev/null 2>&1 || :
  GNUPGHOME="$test_dir/keys" gpgconf --kill all >/dev/null 2>&1 || :
  rm -rf "$test_dir"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
bad() { echo "FAILED: $*" >&2; exit 1; }

# The "live" database: the app's tables and Supabase's accounts.
initdb -D "$test_dir/data" -U postgres -A trust -E UTF8 --no-sync >/dev/null
pg_ctl -D "$test_dir/data" -l "$test_dir/log" -w -o "-k $test_dir -c listen_addresses=''" start >/dev/null
live() { psql -h "$test_dir" -U postgres -d postgres -v ON_ERROR_STOP=1 -XqAt "$@"; }
live <<'SQL'
create schema auth;
create table auth.users (id int primary key, email text);
create table auth.sessions (id int primary key, secret text);
create table public."Workspace" (id int primary key, name text);
create table public."WebhookEvent" (id int primary key, "workspaceId" int references public."Workspace", body text);
insert into auth.users values (1, 'one@example.com'), (2, 'two@example.com');
insert into auth.sessions values (1, 'an open session');
insert into public."Workspace" values (1, 'A very recognisable workspace name');
insert into public."WebhookEvent" select n, 1, md5(n::text) || md5((n * 7)::text) from generate_series(1, 3000) n;
SQL

# Keys: the private one stays in the tester's keyring, the server gets the public one.
export GNUPGHOME="$test_dir/keys"
mkdir -m 700 "$GNUPGHOME"
gpg --batch --quiet --passphrase '' --quick-generate-key 'Backup test' default default never 2>/dev/null
mkdir "$test_dir/config" "$test_dir/bin"
gpg --armor --export 'Backup test' > "$test_dir/config/public-key.asc"
printf '[linkar]\nhost=%s\ndbname=postgres\nuser=postgres\n' "$test_dir" > "$test_dir/config/database.conf"
printf 'https://uptime.test/ping\n' > "$test_dir/config/ping-url"

# Fake curl: only notes which address was opened.
printf '#!/bin/sh\nfor last; do :; done\nprintf "%%s\\n" "$last" >> "%s/pings"\n' "$test_dir" > "$test_dir/bin/curl"
chmod 700 "$test_dir/bin/curl"

folder="$test_dir/copies"
backup() {
  # No keyring, like on the server.
  env -u GNUPGHOME PATH="$test_dir/bin:$PATH" LINKAR_BACKUP_CONFIG="$test_dir/config" \
    LINKAR_BACKUP_DIR="$folder" sh "$here/linkar-backup.sh"
}
days_ago() {
  at=$(($(date -u +%s) - $1 * 86400))
  date -u -d "@$at" +%Y%m%d 2>/dev/null || date -u -r "$at" +%Y%m%d
}
today="$folder/linkar-$(days_ago 0).dump.gpg"

# A good night: one new copy, the last fourteen days stay, older ones go.
mkdir "$folder"
for age in 1 13 14 15 40; do printf 'old' > "$folder/linkar-$(days_ago "$age").dump.gpg"; done
printf 'mine' > "$folder/notes.txt"
backup >/dev/null
[ -s "$today" ] || bad "no copy was made"
for age in 1 13; do [ -f "$folder/linkar-$(days_ago "$age").dump.gpg" ] || bad "the copy of $age days ago is gone"; done
for age in 14 15 40; do [ ! -e "$folder/linkar-$(days_ago "$age").dump.gpg" ] || bad "the copy of $age days ago was kept"; done
[ -f "$folder/notes.txt" ] || bad "a file that is not a copy was deleted"
[ "$(cat "$test_dir/pings")" = "https://uptime.test/ping" ] || bad "the uptime service was not told once"
[ "$(ls -A "$folder" | wc -l | tr -d ' ')" -eq 4 ] || bad "something was left behind: $(ls -A "$folder")"
case $(ls -l "$today") in -rw-------*) ;; *) bad "others may read the copy" ;; esac

# The copy is encrypted, and holds everything but open sessions.
! grep -a -q -e 'recognisable' -e 'example.com' "$today" || bad "the copy can be read without the key"
sh "$here/restore-test.sh" "$today" > "$test_dir/restored" || bad "the copy could not be restored"
for line in '1  public.Workspace' '3000  public.WebhookEvent' '2  auth.users' '0  auth.sessions' \
  'This copy can be restored: 1 workspaces, 2 accounts.'; do
  grep -q -x -F -- "$line" "$test_dir/restored" || bad "the restore does not say: $line"
done

# A damaged copy, or one for another key, does not pass.
head -c 60000 "$today" > "$test_dir/damaged.dump.gpg"
! sh "$here/restore-test.sh" "$test_dir/damaged.dump.gpg" >/dev/null 2>&1 || bad "a damaged copy passed"
{ head -c "$(($(wc -c < "$today") - 4))" "$today"; printf 'XXXX'; } > "$test_dir/changed.dump.gpg"
! sh "$here/restore-test.sh" "$test_dir/changed.dump.gpg" >/dev/null 2>&1 || bad "a changed copy passed"
mkdir -m 700 "$test_dir/none"
! GNUPGHOME="$test_dir/none" sh "$here/restore-test.sh" "$today" >/dev/null 2>&1 || bad "a copy opened without its key"

# The database cannot be reached: no copy, nothing deleted, no ping.
: > "$test_dir/pings"
rm "$today"
printf 'old' > "$folder/linkar-$(days_ago 20).dump.gpg"
sed "s#^host=.*#host=$test_dir/nowhere#" "$test_dir/config/database.conf" > "$test_dir/config/wrong"
mv "$test_dir/config/database.conf" "$test_dir/config/right"
mv "$test_dir/config/wrong" "$test_dir/config/database.conf"
! backup >/dev/null 2>&1 || bad "a failed dump was reported as a copy"
[ ! -e "$today" ] || bad "a failed dump left a copy behind"
[ -f "$folder/linkar-$(days_ago 20).dump.gpg" ] || bad "an old copy was deleted after a failed dump"
[ ! -s "$test_dir/pings" ] || bad "the uptime service was told that a failed night went well"
mv "$test_dir/config/right" "$test_dir/config/database.conf"

# Most of the data is gone: the small copy is kept, no old one is deleted, no ping.
backup >/dev/null
printf 'old' > "$folder/linkar-$(days_ago 20).dump.gpg"
: > "$test_dir/pings"
live -c 'delete from public."WebhookEvent"'
! backup >/dev/null 2>&1 || bad "a much smaller copy raised no alarm"
[ -s "$today" ] || bad "the small copy was thrown away"
[ -f "$folder/linkar-$(days_ago 20).dump.gpg" ] || bad "an old copy was deleted although data is missing"
[ ! -s "$test_dir/pings" ] || bad "the uptime service was told that all is well although data is missing"

# An empty database does not pass the restore test.
live -c 'truncate public."Workspace", public."WebhookEvent"'
backup >/dev/null 2>&1 || :
! sh "$here/restore-test.sh" "$today" >/dev/null 2>&1 || bad "an empty copy passed the restore test"

# No key on the server: it stops before it reads anything.
rm "$test_dir/config/public-key.asc" "$today"
! backup >/dev/null 2>&1 || bad "a copy was made without a key"
[ ! -e "$today" ] || bad "a copy was made without a key"

echo "linkar-backup tests passed"
