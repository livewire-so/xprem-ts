#!/usr/bin/env bash
# Start a transaction-mode PgBouncer in front of a local Postgres for
# the pooler smoke checks in run.mjs. Used by CI
# (.github/workflows/postgres-contract.yml); also runnable locally.
#
# Env: PG_HOST (127.0.0.1), PG_PORT (5432), PG_DB (contract_a),
#      PGBOUNCER_PORT (6432), PGBOUNCER_DIR (mktemp -d)
set -euo pipefail

PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-5432}"
PG_DB="${PG_DB:-contract_a}"
PGBOUNCER_PORT="${PGBOUNCER_PORT:-6432}"
DIR="${PGBOUNCER_DIR:-$(mktemp -d)}"
mkdir -p "$DIR"

if ! command -v pgbouncer >/dev/null 2>&1; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq pgbouncer
fi

# trust auth on the client hop; PGPASSWORD (if set) is what PgBouncer
# presents to the backend. This pooler fronts a throwaway CI database
# and never leaves the runner. max_prepared_statements > 0 is the
# PgBouncer >= 1.21 protocol-level prepared-statement support the
# harness asserts.
printf '"postgres" "%s"\n' "${PGPASSWORD:-}" > "$DIR/userlist.txt"
cat > "$DIR/pgbouncer.ini" <<EOF
[databases]
$PG_DB = host=$PG_HOST port=$PG_PORT dbname=$PG_DB
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = $PGBOUNCER_PORT
auth_type = trust
auth_file = $DIR/userlist.txt
pool_mode = transaction
max_prepared_statements = 200
default_pool_size = 5
unix_socket_dir = $DIR
logfile = $DIR/pgbouncer.log
pidfile = $DIR/pgbouncer.pid
EOF

pgbouncer -d "$DIR/pgbouncer.ini"
for _ in $(seq 1 50); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$PGBOUNCER_PORT") 2>/dev/null; then
    exec 3>&- 3<&-
    echo "pgbouncer listening on 127.0.0.1:$PGBOUNCER_PORT (dir $DIR)"
    exit 0
  fi
  sleep 0.2
done
echo "pgbouncer failed to start; log:" >&2
cat "$DIR/pgbouncer.log" >&2 || true
exit 1
