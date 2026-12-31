#!/usr/bin/env bash
# Stage-3 probe 2 (local part): Postgres transaction/lock semantics
# direct vs PgBouncer transaction pooling, on a throwaway local
# cluster (initdb in mktemp, removed on exit). Demonstrates, rather
# than assumes, the session-advisory-lock failure mode behind G-05:
# a session lock taken through a transaction pooler survives client
# disconnect because the backend returns to the pool still holding it.
# This is a development gate only; Supavisor/Hyperdrive deployed
# smokes remain release-gate work (docs/porting/pilot/probes.md).
#
# Requires: postgresql-16 binaries, pgbouncer, psql.
# Run: bash scripts/porting/pilot/probe-pg-pooler.sh
set -u
PGBIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"
[ -n "$PGBIN" ] && [ -x "${AS_PG[@]}" "$PGBIN/initdb" ] || { echo "FAIL no postgresql binaries"; exit 1; }
command -v pgbouncer >/dev/null || { echo "FAIL no pgbouncer"; exit 1; }
PGPORT="${PROBE_PG_PORT:-55432}"
PBPORT="${PROBE_PB_PORT:-56432}"
DIR="$(mktemp -d /tmp/probe-pg.XXXXXX)"
PASS=0; FAIL=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "PASS $1 -- $3"; PASS=$((PASS+1));
  else echo "FAIL $1 -- expected [$2] got [$3]"; FAIL=$((FAIL+1)); fi
}
# initdb/postgres refuse to run as root; drop to the postgres user.
AS_PG=()
if [ "$(id -u)" = 0 ]; then AS_PG=(runuser -u postgres --); chown postgres "$DIR"; fi
cleanup() {
  [ -f "$DIR/pgbouncer.pid" ] && kill "$(cat "$DIR/pgbouncer.pid")" 2>/dev/null
  "${AS_PG[@]}" "$PGBIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1
  rm -rf "$DIR"
}
trap cleanup EXIT

"${AS_PG[@]}" "$PGBIN/initdb" -D "$DIR/data" -U postgres --auth=trust >/dev/null 2>&1 || { echo "FAIL initdb"; exit 1; }
"${AS_PG[@]}" "$PGBIN/pg_ctl" -D "$DIR/data" -o "-p $PGPORT -k $DIR -c listen_addresses=127.0.0.1" -l "$DIR/pg.log" start >/dev/null || { echo "FAIL pg start"; tail -5 "$DIR/pg.log"; exit 1; }
printf '"postgres" ""\n' > "$DIR/userlist.txt"
cat > "$DIR/pgbouncer.ini" <<EOF
[databases]
* = host=127.0.0.1 port=$PGPORT
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = $PBPORT
auth_type = trust
auth_file = $DIR/userlist.txt
pool_mode = transaction
max_prepared_statements = 200
default_pool_size = 2
admin_users = postgres
stats_users = postgres
unix_socket_dir = $DIR
logfile = $DIR/pgbouncer.log
pidfile = $DIR/pgbouncer.pid
EOF
chmod 644 "$DIR/userlist.txt" "$DIR/pgbouncer.ini"
"${AS_PG[@]}" pgbouncer -d "$DIR/pgbouncer.ini" || { echo "FAIL pgbouncer start"; exit 1; }
for _ in $(seq 1 50); do pg_isready -h 127.0.0.1 -p "$PBPORT" >/dev/null 2>&1 && break; sleep 0.2; done

DIRECT="host=127.0.0.1 port=$PGPORT user=postgres dbname=postgres"
POOLER="host=127.0.0.1 port=$PBPORT user=postgres dbname=postgres"
q() { psql "$1" -X -q -t -A -v ON_ERROR_STOP=1 -c "$2" 2>&1; }
echo "INFO $("$PGBIN/postgres" --version), $(pgbouncer --version 2>&1 | head -1), pool_mode=$(q "host=127.0.0.1 port=$PBPORT user=postgres dbname=pgbouncer" "SHOW CONFIG" | awk -F'|' '$1=="pool_mode"{print $2}')"

q "$DIRECT" "CREATE TABLE t (id int primary key, v int); INSERT INTO t VALUES (1, 0)" >/dev/null

# 1. Transaction atomicity, direct and pooled: rollback leaves no row.
q "$POOLER" "BEGIN; INSERT INTO t VALUES (2, 2); ROLLBACK" >/dev/null
check "pooler tx rollback is atomic" "1" "$(q "$DIRECT" "SELECT count(*) FROM t")"
q "$POOLER" "BEGIN; UPDATE t SET v = 1 WHERE id = 1; COMMIT" >/dev/null
check "pooler tx commit is visible direct" "1" "$(q "$DIRECT" "SELECT v FROM t WHERE id = 1")"

# 2. FOR UPDATE contention through the pooler: holder pins its backend
# for the transaction; a contender with lock_timeout must fail.
psql "$POOLER" -X -q -c "BEGIN; SELECT * FROM t WHERE id = 1 FOR UPDATE; SELECT pg_sleep(3); COMMIT" >/dev/null 2>&1 &
HOLDER=$!
sleep 0.7
OUT="$(q "$POOLER" "BEGIN; SET LOCAL lock_timeout = '500ms'; SELECT * FROM t WHERE id = 1 FOR UPDATE; COMMIT")"
case "$OUT" in *"canceling statement due to lock timeout"*) R=timeout;; *) R="$OUT";; esac
check "FOR UPDATE contender times out through pooler" "timeout" "$R"
wait "$HOLDER"
check "row lock released after holder commit" "1" \
  "$(q "$POOLER" "BEGIN; SET LOCAL lock_timeout = '500ms'; SELECT v FROM t WHERE id = 1 FOR UPDATE; COMMIT" | head -1)"

# 3. Session advisory lock, direct: released on client disconnect.
q "$DIRECT" "SELECT pg_advisory_lock(424242)" >/dev/null   # client exits here
check "direct session lock released on disconnect" "t" \
  "$(q "$DIRECT" "SELECT pg_try_advisory_lock(424242)")"
q "$DIRECT" "SELECT pg_advisory_unlock(424242)" >/dev/null

# 4. Session advisory lock through transaction pooler: the failure mode.
# Client takes the lock in autocommit and disconnects; the backend
# returns to the pool still holding it, so nobody else can take it.
q "$POOLER" "SELECT pg_advisory_lock(434343)" >/dev/null   # client exits here
sleep 0.3
# The leak assertion must come from a direct client: a pooled
# pg_try_advisory_lock can land on the very backend holding the lock
# and return t by re-entrancy, masking the leak (observed in run 1).
check "pooler session lock LEAKS past client disconnect (G-05)" "f" \
  "$(q "$DIRECT" "SELECT pg_try_advisory_lock(434343)")"
echo "INFO pooled try-lock after leak (t = re-entrant on holding backend, masks leak): $(q "$POOLER" "SELECT pg_try_advisory_lock(434343)")"
# Unlock from a fresh pooled client succeeds only if it lands on the
# holding backend; either way one lock count remains leaked in the pool.
echo "INFO fresh pooled client unlock attempt: $(q "$POOLER" "SELECT pg_advisory_unlock(434343)"); direct try after: $(q "$DIRECT" "SELECT pg_try_advisory_lock(434343)")"

# 5. Transaction advisory lock through the pooler: correct semantics.
psql "$POOLER" -X -q -c "BEGIN; SELECT pg_advisory_xact_lock(444444); SELECT pg_sleep(3); COMMIT" >/dev/null 2>&1 &
HOLDER=$!
sleep 0.7
check "xact lock held during pooled tx" "f" \
  "$(q "$POOLER" "BEGIN; SELECT pg_try_advisory_xact_lock(444444); COMMIT" | grep -E '^[tf]$' | head -1)"
wait "$HOLDER"
check "xact lock released at pooled commit" "t" \
  "$(q "$POOLER" "BEGIN; SELECT pg_try_advisory_xact_lock(444444); COMMIT" | grep -E '^[tf]$' | head -1)"

# 6. SQL-level PREPARE is session state: through the pooler, EXECUTE
# on a reassigned backend fails. Count failures over 10 attempts
# (protocol-level prepared statements are a driver concern, G-06).
# Sequential pooled clients reuse the same idle backend, masking this;
# force reassignment: occupy backend 1, PREPARE on backend 2, occupy
# backend 2, release backend 1, then EXECUTE must land on backend 1.
psql "$POOLER" -X -q -c "BEGIN; SELECT pg_sleep(4); COMMIT" >/dev/null 2>&1 &
H1=$!
sleep 0.7
q "$POOLER" "PREPARE pp AS SELECT 1" >/dev/null
psql "$POOLER" -X -q -c "BEGIN; SELECT pg_sleep(4); COMMIT" >/dev/null 2>&1 &
H2=$!
sleep 0.7
wait "$H1"
OUT="$(q "$POOLER" "EXECUTE pp")"
case "$OUT" in *"does not exist"*) R=missing;; *) R="$OUT";; esac
check "SQL PREPARE does not survive backend reassignment" "missing" "$R"
wait "$H2"

echo "probe-pg-pooler: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
