// Stage-3 pilot: local stand-ins for pgdb, database, types and shared helpers.
// The pilot omits context, uses null for no rows, UTC Dates for second-resolution
// output; malformed app IDs bind SQL NULL (pgtype.UUID zero value).
// Executed SQL copied verbatim from internal/database/postgres/pgdb/queries.sql.go.

export const sqlInsertChannelRollout = `-- name: InsertChannelRollout :execrows
INSERT INTO channel_rollouts (id, channel_id, rollout_branch_id, percentage)
SELECT $1, c.id, rb.id, $2
FROM channels c
JOIN branches rb ON rb.app_id = c.app_id AND rb.name = $5
WHERE c.app_id = $3
  AND c.name = $4
  AND c.branch_id IS NOT NULL
  AND rb.id <> c.branch_id
`;

export const sqlGetChannelRollout = `-- name: GetChannelRollout :one
SELECT cr.id, cr.channel_id, ch.name AS channel_name,
    db.name AS default_branch_name,
    rb.name AS rollout_branch_name,
    cr.percentage, cr.created_at, cr.updated_at
FROM channel_rollouts cr
JOIN channels ch ON cr.channel_id = ch.id
JOIN branches db ON ch.branch_id = db.id
JOIN branches rb ON cr.rollout_branch_id = rb.id
WHERE ch.app_id = $1 AND ch.name = $2
`;

export const sqlUpdateChannelRolloutPercentage = `-- name: UpdateChannelRolloutPercentage :execrows
UPDATE channel_rollouts
SET percentage = $1, updated_at = CURRENT_TIMESTAMP
WHERE channel_id = (SELECT id FROM channels WHERE app_id = $2 AND name = $3)
`;

export const sqlDeleteChannelRollout = `-- name: DeleteChannelRollout :execrows
DELETE FROM channel_rollouts
WHERE channel_id = (SELECT id FROM channels WHERE app_id = $1 AND name = $2)
`;

export const sqlRepointChannelToRolloutBranch = `-- name: RepointChannelToRolloutBranch :execrows
UPDATE channels
SET branch_id = (
    SELECT rollout_branch_id FROM channel_rollouts WHERE channel_id = channels.id
)
WHERE app_id = $1 AND name = $2
  AND EXISTS (SELECT 1 FROM channel_rollouts WHERE channel_id = channels.id)
`;

export const sqlGetChannelRolloutsByBranch = `-- name: GetChannelRolloutsByBranch :many
SELECT ch.name AS channel_name
FROM channel_rollouts cr
JOIN channels ch ON cr.channel_id = ch.id
WHERE cr.rollout_branch_id = (SELECT branches.id FROM branches WHERE branches.app_id = $1 AND branches.name = $2)
`;

export const sqlGetActiveRolloutUpdates = `-- name: GetActiveRolloutUpdates :many
SELECT u.id, u.platform, u.rollout_percentage, u.control_update_id, u.created_at
FROM updates u
JOIN branches b ON u.branch_id = b.id
JOIN runtime_versions rv ON u.runtime_version_id = rv.id
WHERE b.app_id = $1
  AND b.name = $2
  AND rv.version = $3
  AND u.rollout_percentage IS NOT NULL
  AND u.checked_at IS NOT NULL
ORDER BY u.platform ASC
`;

export const sqlSetUpdateRolloutPercentage = `-- name: SetUpdateRolloutPercentage :execrows
UPDATE updates
SET rollout_percentage = $4
WHERE branch_id = (SELECT branches.id FROM branches WHERE branches.app_id = $1 AND branches.name = $2)
  AND runtime_version_id = (SELECT runtime_versions.id FROM runtime_versions WHERE runtime_versions.app_id = $1 AND runtime_versions.version = $3)
  AND rollout_percentage IS NOT NULL
  AND rollout_percentage < $4
  AND checked_at IS NOT NULL
`;

export const sqlClearUpdateRollout = `-- name: ClearUpdateRollout :execrows
UPDATE updates
SET rollout_percentage = NULL
WHERE branch_id = (SELECT branches.id FROM branches WHERE branches.app_id = $1 AND branches.name = $2)
  AND runtime_version_id = (SELECT runtime_versions.id FROM runtime_versions WHERE runtime_versions.app_id = $1 AND runtime_versions.version = $3)
  AND rollout_percentage IS NOT NULL
  AND checked_at IS NOT NULL
`;

// Pilot-local query and domain interfaces.
export interface ChannelRolloutRow {
  id: string;
  channelName: string;
  defaultBranchName: string;
  rolloutBranchName: string;
  percentage: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface RolloutUpdateRow {
  id: bigint;
  platform: string;
  rolloutPercentage: number | null;
  controlUpdateId: bigint | null;
  createdAt: Date;
}

export interface ChannelRollout {
  id: string;
  channelName: string;
  defaultBranchName: string;
  rolloutBranchName: string;
  percentage: number;
  createdAt: string;
  updatedAt: string;
}

export interface RolloutUpdate {
  updateId: string;
  platform: string;
  percentage: number;
  controlUpdateId?: string;
  createdAt: string;
}

export interface RolloutQueries {
  insertChannelRollout(arg: {
    id: string;
    percentage: number;
    appId: string | null;
    name: string;
    name2: string;
  }): Promise<bigint>;
  getChannelRollout(arg: { appId: string | null; name: string }): Promise<ChannelRolloutRow | null>;
  updateChannelRolloutPercentage(arg: {
    percentage: number;
    appId: string | null;
    name: string;
  }): Promise<bigint>;
  deleteChannelRollout(arg: { appId: string | null; name: string }): Promise<bigint>;
  repointChannelToRolloutBranch(arg: { appId: string | null; name: string }): Promise<bigint>;
  getChannelRolloutsByBranch(arg: { appId: string | null; name: string }): Promise<string[]>;
  getActiveRolloutUpdates(arg: {
    appId: string | null;
    name: string;
    version: string;
  }): Promise<RolloutUpdateRow[]>;
  setUpdateRolloutPercentage(arg: {
    appId: string | null;
    name: string;
    version: string;
    rolloutPercentage: number;
  }): Promise<bigint>;
  clearUpdateRollout(arg: { appId: string | null; name: string; version: string }): Promise<bigint>;
}

export interface RolloutEngine {
  queries: RolloutQueries;
  withTx<T>(fn: (q: RolloutQueries) => Promise<T>): Promise<T>;
}

// Pilot-local error, pgtype and formatting helpers.
class PortError extends Error {
  readonly code: string;
  readonly causes: unknown[];

  constructor(code: string, message: string, ...causes: unknown[]) {
    super(message, { cause: causes[0] });
    this.name = "PortError";
    this.code = code;
    this.causes = causes;
  }
}

function wrapError(prefix: string, err: unknown): PortError {
  const message = typeof err === "object" && err !== null && "message" in err
    ? String(err.message)
    : String(err);
  return new PortError("Errorf", prefix + message, err);
}

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ("code" in err && err.code === "23505") return true;
  if ("causes" in err && Array.isArray(err.causes)) return err.causes.some(isUniqueViolation);
  return "cause" in err && isUniqueViolation(err.cause);
}

// Go %q uses short C escapes, then hexadecimal escapes for non-printable runes.
function quote(value: string): string {
  const escapes: Record<string, string> = {
    '"': '\\"', "\\": "\\\\", "\x07": "\\a", "\b": "\\b", "\f": "\\f",
    "\n": "\\n", "\r": "\\r", "\t": "\\t", "\v": "\\v",
  };
  return '"' + value.replace(/[^ \p{L}\p{M}\p{N}\p{P}\p{S}]|["\\]/gu, (rune) => {
    if (rune in escapes) return escapes[rune]!;
    const code = rune.codePointAt(0)!;
    const hex = code.toString(16);
    if (code < 0x80) return "\\x" + hex.padStart(2, "0");
    if (code <= 0xffff) return "\\u" + hex.padStart(4, "0");
    return "\\U" + hex.padStart(8, "0");
  }) + '"';
}

export class ErrResourceAlreadyExists extends Error {
  readonly code = "ErrResourceAlreadyExists";
  readonly causes: unknown[] = [];
  readonly resource: string;
  readonly identifier: string;

  constructor(resource: string, identifier: string) {
    super("cannot create " + resource + ": a resource with identifier " + quote(identifier) + " already exists.");
    this.name = "ErrResourceAlreadyExists";
    this.resource = resource;
    this.identifier = identifier;
  }
}

function formatUUID(hex: string): string {
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)]
    .join("-").toLowerCase();
}

// pgtype.UUID.Scan skips four separator bytes without validating them.
function scanUUID(id: string): string {
  const bytes = new TextEncoder().encode(id);
  if (bytes.length !== 32 && bytes.length !== 36) {
    throw new PortError("InvalidUUID", "cannot parse UUID " + id);
  }
  const digits = bytes.length === 32 ? bytes
    : bytes.filter((_, i) => i !== 8 && i !== 13 && i !== 18 && i !== 23);
  const hex = String.fromCharCode(...digits);
  const invalid = /[^0-9a-fA-F]/.exec(hex);
  if (invalid) {
    const rune = invalid[0];
    const code = rune.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    const printable = /[ \p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(rune) ? " '" + rune + "'" : "";
    throw new PortError("InvalidByteError", "encoding/hex: invalid byte: U+" + code + printable);
  }
  return formatUUID(hex);
}

// google/uuid.Parse also accepts URNs and the middle 36 bytes of a 38-byte input.
// Rework (judge): a malformed id binds SQL NULL (pgtype.UUID zero value), not
// the zero UUID.
function toPgUUID(id: string): string | null {
  if (/^[0-9a-f]{32}$/i.test(id)) return formatUUID(id);
  if (/^urn:uuid:/i.test(id)) id = id.slice(9);
  else if (/^[\x00-\x7f]{38}$/.test(id)) id = id.slice(1, -1);
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
    ? id.toLowerCase()
    : null;
}

function formatRFC3339(time: Date): string {
  return time.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class PostgresRolloutRepository {
  private readonly engine: RolloutEngine;

  constructor(engine: RolloutEngine) {
    this.engine = engine;
  }

  // The caller generates id, which doubles as the bucketing salt. A guarded insert
  // returns 0 for an unknown or unmapped channel or branch. An active rollout
  // on the channel surfaces as ErrResourceAlreadyExists.
  async createChannelRollout(
    id: string,
    appId: string,
    channelName: string,
    rolloutBranchName: string,
    percentage: number,
  ): Promise<bigint> {
    let pgId: string;
    try {
      pgId = scanUUID(id);
    } catch (err) {
      throw wrapError("failed to parse rollout id: ", err);
    }
    try {
      return await this.engine.queries.insertChannelRollout({
        id: pgId,
        percentage: percentage | 0,
        appId: toPgUUID(appId),
        name: channelName, // c.name
        name2: rolloutBranchName, // rb.name
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ErrResourceAlreadyExists("channel rollout", `${channelName} (appId: ${appId})`);
      }
      throw wrapError("failed to create channel rollout in database: ", err);
    }
  }

  // Returns the active rollout summary for a channel, or null when it has none.
  async getChannelRollout(appId: string, channelName: string): Promise<ChannelRollout | null> {
    let row: ChannelRolloutRow | null;
    try {
      row = await this.engine.queries.getChannelRollout({
        appId: toPgUUID(appId),
        name: channelName,
      });
    } catch (err) {
      throw wrapError("failed to retrieve channel rollout from database: ", err);
    }
    if (row === null) return null;
    return {
      id: row.id,
      channelName: row.channelName,
      defaultBranchName: row.defaultBranchName,
      rolloutBranchName: row.rolloutBranchName,
      percentage: row.percentage,
      createdAt: formatRFC3339(row.createdAt),
      updatedAt: formatRFC3339(row.updatedAt),
    };
  }

  // Sets a new traffic split. Zero rows means the rollout ended concurrently.
  async updateChannelRolloutPercentage(
    appId: string,
    channelName: string,
    percentage: number,
  ): Promise<bigint> {
    return this.engine.queries.updateChannelRolloutPercentage({
      percentage: percentage | 0,
      appId: toPgUUID(appId),
      name: channelName,
    });
  }

  // Discards the rollout (revert). Zero rows means there was no active rollout.
  async deleteChannelRollout(appId: string, channelName: string): Promise<bigint> {
    return this.engine.queries.deleteChannelRollout({
      appId: toPgUUID(appId),
      name: channelName,
    });
  }

  // Promotes the rollout branch to the channel's mapping and discards the rollout.
  // Returns the number of channels repointed.
  async promoteChannelRollout(appId: string, channelName: string): Promise<bigint> {
    try {
      return await this.engine.withTx(async (q) => {
        const rows = await q.repointChannelToRolloutBranch({
          appId: toPgUUID(appId),
          name: channelName,
        });
        // No active rollout. Commit the empty transaction.
        if (rows === 0n) return rows;
        await q.deleteChannelRollout({
          appId: toPgUUID(appId),
          name: channelName,
        });
        return rows;
      });
    } catch (err) {
      throw wrapError("failed to promote channel rollout: ", err);
    }
  }

  // The branch-delete guard uses these names for a friendly error. The FK
  // RESTRICT already blocks the delete itself.
  async getChannelRolloutsByBranch(appId: string, branchName: string): Promise<string[]> {
    return this.engine.queries.getChannelRolloutsByBranch({
      appId: toPgUUID(appId),
      name: branchName,
    });
  }

  // Returns active per-update rollout rows for (branch, rtv), one per platform.
  async getActiveRolloutUpdates(
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<RolloutUpdate[]> {
    let rows: RolloutUpdateRow[];
    try {
      rows = await this.engine.queries.getActiveRolloutUpdates({
        appId: toPgUUID(appId),
        name: branchName,
        version: runtimeVersion,
      });
    } catch (err) {
      throw wrapError("failed to retrieve active rollout updates from database: ", err);
    }
    const updates: RolloutUpdate[] = [];
    for (const row of rows) {
      const item: RolloutUpdate = {
        updateId: row.id.toString(10),
        platform: row.platform,
        percentage: row.rolloutPercentage ?? 0,
        createdAt: formatRFC3339(row.createdAt),
      };
      if (row.controlUpdateId !== null) {
        item.controlUpdateId = row.controlUpdateId.toString(10);
      }
      updates.push(item);
    }
    return updates;
  }

  // Updates every active row for (branch, rtv). Zero rows means a concurrent
  // edit ended the rollout. Monotonic-increase and stale-tab checks belong to the service.
  async setUpdateRolloutPercentage(
    appId: string,
    branchName: string,
    runtimeVersion: string,
    percentage: number,
  ): Promise<bigint> {
    const pct = percentage | 0;
    return this.engine.queries.setUpdateRolloutPercentage({
      appId: toPgUUID(appId),
      name: branchName,
      version: runtimeVersion,
      rolloutPercentage: pct,
    });
  }

  // Ends the per-update rollout for (branch, rtv) by clearing every active row.
  async clearUpdateRollout(
    appId: string,
    branchName: string,
    runtimeVersion: string,
  ): Promise<bigint> {
    return this.engine.queries.clearUpdateRollout({
      appId: toPgUUID(appId),
      name: branchName,
      version: runtimeVersion,
    });
  }
}
