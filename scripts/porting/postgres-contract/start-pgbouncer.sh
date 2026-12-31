#!/usr/bin/env bash
# Start a transaction-mode PgBouncer in front of a local Postgres for
# the pooler checks in run.mjs. Used by CI
# (.github/workflows/postgres-contract.yml); also runnable locally.
#
# Env: PG_HOST (127.0.0.1), PG_PORT (5432),
#      PGBOUNCER_PORT (16432 -- deliberately not PgBouncer's default
#      6432, so a distro service cannot collide with or impersonate
#      this instance), PGBOUNCER_DIR (mktemp -d)
#
# The database entry is a wildcard: run.mjs creates uniquely named
# databases per run and rewrites POOLER_URL to its own database, so
# the pooler must route arbitrary names to the backend. This pooler
# fronts a throwaway CI database and never leaves the runner.
set -euo pipefail

PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-5432}"
PGBOUNCER_PORT="${PGBOUNCER_PORT:-16432}"
DIR="${PGBOUNCER_DIR:-$(mktemp -d)}"
mkdir -p "$DIR"

# Refuse to start if something already listens on our port: a
# readiness probe must never be satisfied by a foreign process
# (e.g. the distro pgbouncer service on its default port).
if (exec 3<>"/dev/tcp/127.0.0.1/$PGBOUNCER_PORT") 2>/dev/null; then
  exec 3>&- 3<&-
  echo "port $PGBOUNCER_PORT already in use; refusing to start" >&2
  exit 1
fi

if ! command -v pgbouncer >/dev/null 2>&1; then
  # Prevent the package's postinst from starting its default service
  # (which would listen on 6432 with a distro config).
  if [ ! -e /usr/sbin/policy-rc.d ]; then
    printf '#!/bin/sh\nexit 101\n' | sudo tee /usr/sbin/policy-rc.d >/dev/null
    sudo chmod +x /usr/sbin/policy-rc.d
    trap 'sudo rm -f /usr/sbin/policy-rc.d' EXIT
  fi
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq pgbouncer
fi

# trust auth on the client hop; PGPASSWORD (if set) is what PgBouncer
# presents to the backend. max_prepared_statements > 0 is the
# PgBouncer >= 1.21 protocol-level prepared-statement support the
# harness asserts. default_pool_size=2 lets the harness occupy every
# backend and compel reassignment. admin/stats users let run.mjs
# verify pool_mode via SHOW CONFIG on the pgbouncer console.
printf '"postgres" "%s"\n' "${PGPASSWORD:-}" > "$DIR/userlist.txt"
cat > "$DIR/pgbouncer.ini" <<EOF
[databases]
* = host=$PG_HOST port=$PG_PORT
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = $PGBOUNCER_PORT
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
pgbouncer -d "$DIR/pgbouncer.ini"
for _ in $(seq 1 50); do
  # Readiness = our pid alive + its log says the process is up + the
  # port accepts. A bare TCP accept is not proof it is our PgBouncer;
  # run.mjs additionally verifies SHOW CONFIG pool_mode=transaction.
  if [ -f "$DIR/pgbouncer.pid" ] \
     && kill -0 "$(cat "$DIR/pgbouncer.pid")" 2>/dev/null \
     && grep -q "process up" "$DIR/pgbouncer.log" 2>/dev/null \
     && (exec 3<>"/dev/tcp/127.0.0.1/$PGBOUNCER_PORT") 2>/dev/null; then
    exec 3>&- 3<&-
    echo "pgbouncer (pid $(cat "$DIR/pgbouncer.pid")) listening on 127.0.0.1:$PGBOUNCER_PORT (dir $DIR)"
    exit 0
  fi
  sleep 0.2
done
echo "pgbouncer failed to start; log:" >&2
cat "$DIR/pgbouncer.log" >&2 || true
exit 1
