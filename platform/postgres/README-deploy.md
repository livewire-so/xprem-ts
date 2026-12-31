# Postgres deployment notes

Procedure and gate criteria: `docs/porting/stage6-hosting.md`.
Schema, migrations (49 SQL + 3 Go units), and SQL text are
unchanged from the Go build; only the driver/connection layer
differs per runtime (`platform/README.md`, D-4).

- One database serves Go and TS builds during mixed operation;
  returning to Go needs no restore or conversion. Migration
  execution is a single release job (CI/Node), never per-replica
  or per-edge-instance (D-5).
- Connection shape per runtime: Node/Bun direct + pool; Workers
  via Hyperdrive (direct-connection baseline, query cache off);
  Vercel via transaction-mode pooler, pool max 1; Supabase Edge
  via Supavisor transaction mode, pool size 1.
- Transaction-mode poolers break session-scoped features
  (advisory lock, LISTEN/NOTIFY, prepared statements). Periodic
  single-fire therefore rests on the river_job unique index;
  prove it by racing instances on real Postgres (gate 5) instead
  of assuming lock semantics.
- Roles: app role with DML on OTA tables only; migration role
  separate. On Supabase, OTA tables are service-role-only and
  must not be exposed through the Data API.
- Backup/restore is part of the recovery rehearsal (gate 12):
  restore must be verified against object-store and signing-key
  references, not just row counts.
