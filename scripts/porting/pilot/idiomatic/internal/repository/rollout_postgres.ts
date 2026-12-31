// Idiomatic edition (pilot double translation) of internal/repository/rollout_postgres.go.
// Executed-SQL constants are byte-identical to the sqlc-generated pgdb constants
// (PORTING.md section 10, baseline (b)); the driver/engine is injected.
export const sqlInsertChannelRollout = "-- name: InsertChannelRollout :execrows\nINSERT INTO channel_rollouts (id, channel_id, rollout_branch_id, percentage)\nSELECT $1, c.id, rb.id, $2\nFROM channels c\nJOIN branches rb ON rb.app_id = c.app_id AND rb.name = $5\nWHERE c.app_id = $3\n  AND c.name = $4\n  AND c.branch_id IS NOT NULL\n  AND rb.id <> c.branch_id\n";
export const sqlGetChannelRollout = "-- name: GetChannelRollout :one\nSELECT cr.id, cr.channel_id, ch.name AS channel_name,\n    db.name AS default_branch_name,\n    rb.name AS rollout_branch_name,\n    cr.percentage, cr.created_at, cr.updated_at\nFROM channel_rollouts cr\nJOIN channels ch ON cr.channel_id = ch.id\nJOIN branches db ON ch.branch_id = db.id\nJOIN branches rb ON cr.rollout_branch_id = rb.id\nWHERE ch.app_id = $1 AND ch.name = $2\n";
export const sqlUpdateChannelRolloutPercentage = "-- name: UpdateChannelRolloutPercentage :execrows\nUPDATE channel_rollouts\nSET percentage = $1, updated_at = CURRENT_TIMESTAMP\nWHERE channel_id = (SELECT id FROM channels WHERE app_id = $2 AND name = $3)\n";
export const sqlDeleteChannelRollout = "-- name: DeleteChannelRollout :execrows\nDELETE FROM channel_rollouts\nWHERE channel_id = (SELECT id FROM channels WHERE app_id = $1 AND name = $2)\n";
export const sqlRepointChannelToRolloutBranch = "-- name: RepointChannelToRolloutBranch :execrows\nUPDATE channels\nSET branch_id = (\n    SELECT rollout_branch_id FROM channel_rollouts WHERE channel_id = channels.id\n)\nWHERE app_id = $1 AND name = $2\n  AND EXISTS (SELECT 1 FROM channel_rollouts WHERE channel_id = channels.id)\n";
export const sqlGetChannelRolloutsByBranch = "-- name: GetChannelRolloutsByBranch :many\nSELECT ch.name AS channel_name\nFROM channel_rollouts cr\nJOIN channels ch ON cr.channel_id = ch.id\nWHERE cr.rollout_branch_id = (SELECT branches.id FROM branches WHERE branches.app_id = $1 AND branches.name = $2)\n";
export const sqlGetActiveRolloutUpdates = "-- name: GetActiveRolloutUpdates :many\nSELECT u.id, u.platform, u.rollout_percentage, u.control_update_id, u.created_at\nFROM updates u\nJOIN branches b ON u.branch_id = b.id\nJOIN runtime_versions rv ON u.runtime_version_id = rv.id\nWHERE b.app_id = $1\n  AND b.name = $2\n  AND rv.version = $3\n  AND u.rollout_percentage IS NOT NULL\n  AND u.checked_at IS NOT NULL\nORDER BY u.platform ASC\n";
export const sqlSetUpdateRolloutPercentage = "-- name: SetUpdateRolloutPercentage :execrows\nUPDATE updates\nSET rollout_percentage = $4\nWHERE branch_id = (SELECT branches.id FROM branches WHERE branches.app_id = $1 AND branches.name = $2)\n  AND runtime_version_id = (SELECT runtime_versions.id FROM runtime_versions WHERE runtime_versions.app_id = $1 AND runtime_versions.version = $3)\n  AND rollout_percentage IS NOT NULL\n  AND rollout_percentage < $4\n  AND checked_at IS NOT NULL\n";
export const sqlClearUpdateRollout = "-- name: ClearUpdateRollout :execrows\nUPDATE updates\nSET rollout_percentage = NULL\nWHERE branch_id = (SELECT branches.id FROM branches WHERE branches.app_id = $1 AND branches.name = $2)\n  AND runtime_version_id = (SELECT runtime_versions.id FROM runtime_versions WHERE runtime_versions.app_id = $1 AND runtime_versions.version = $3)\n  AND rollout_percentage IS NOT NULL\n  AND checked_at IS NOT NULL\n";

export class ErrResourceAlreadyExists extends Error {
  resource: string;
  identifier: string;
  constructor(resource: string, identifier: string) {
    super(`cannot create ${resource}: a resource with identifier "${identifier}" already exists.`);
    this.name = "ErrResourceAlreadyExists";
    this.resource = resource;
    this.identifier = identifier;
  }
}

export interface ChannelRolloutRow {
  id: string; channelName: string; defaultBranchName: string;
  rolloutBranchName: string; percentage: number; createdAt: Date; updatedAt: Date;
}
export interface RolloutUpdateRow {
  id: bigint; platform: string; rolloutPercentage: number | null;
  controlUpdateId: bigint | null; createdAt: Date;
}
export interface ChannelRollout {
  id: string; channelName: string; defaultBranchName: string;
  rolloutBranchName: string; percentage: number; createdAt: string; updatedAt: string;
}
export interface RolloutUpdate {
  updateId: string; platform: string; percentage: number;
  controlUpdateId?: string; createdAt: string;
}

// Query layer mirroring pgdb.Queries; params keep sqlc field order/names in camelCase.
export interface RolloutQueries {
  insertChannelRollout(p: { id: string; percentage: number; appId: string | null; name: string; name2: string }): Promise<bigint>;
  getChannelRollout(p: { appId: string | null; name: string }): Promise<ChannelRolloutRow | null>;
  updateChannelRolloutPercentage(p: { percentage: number; appId: string | null; name: string }): Promise<bigint>;
  deleteChannelRollout(p: { appId: string | null; name: string }): Promise<bigint>;
  repointChannelToRolloutBranch(p: { appId: string | null; name: string }): Promise<bigint>;
  getChannelRolloutsByBranch(p: { appId: string | null; name: string }): Promise<string[]>;
  getActiveRolloutUpdates(p: { appId: string | null; name: string; version: string }): Promise<RolloutUpdateRow[]>;
  setUpdateRolloutPercentage(p: { appId: string | null; name: string; version: string; rolloutPercentage: number }): Promise<bigint>;
  clearUpdateRollout(p: { appId: string | null; name: string; version: string }): Promise<bigint>;
}
export interface RolloutEngine {
  queries: RolloutQueries;
  withTx<T>(fn: (q: RolloutQueries) => Promise<T>): Promise<T>;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// google/uuid Parse also accepts braced, URN, and raw 32-hex forms; a malformed
// id maps to SQL NULL (pgtype.UUID zero value), not the zero UUID.
function parseUuid(id: string): string | null {
  let s = id;
  if (s.startsWith("urn:uuid:")) s = s.slice(9);
  if (s.startsWith("{") && s.endsWith("}")) s = s.slice(1, -1);
  if (/^[0-9a-fA-F]{32}$/.test(s)) s = `${s.slice(0,8)}-${s.slice(8,12)}-${s.slice(12,16)}-${s.slice(16,20)}-${s.slice(20)}`;
  return UUID_RE.test(s) ? s.toLowerCase() : null;
}
const toPgUuid = (id: string): string | null => parseUuid(id);
const rfc3339 = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const isUniqueViolation = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: string }).code === "23505";
const wrap = (prefix: string, e: unknown): Error =>
  new Error(`${prefix}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });

export class PostgresRolloutRepository {
  private engine: RolloutEngine;
  constructor(engine: RolloutEngine) { this.engine = engine; }

  async createChannelRollout(id: string, appId: string, channelName: string, rolloutBranchName: string, percentage: number): Promise<bigint> {
    const parsedId = parseUuid(id);
    if (parsedId === null) throw new Error(`failed to parse rollout id: invalid UUID: ${id}`);
    try {
      return await this.engine.queries.insertChannelRollout({
        id: parsedId, percentage: percentage | 0, appId: toPgUuid(appId),
        name: channelName, name2: rolloutBranchName,
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ErrResourceAlreadyExists("channel rollout", `${channelName} (appId: ${appId})`);
      }
      throw wrap("failed to create channel rollout in database", e);
    }
  }

  async getChannelRollout(appId: string, channelName: string): Promise<ChannelRollout | null> {
    let row: ChannelRolloutRow | null;
    try {
      row = await this.engine.queries.getChannelRollout({ appId: toPgUuid(appId), name: channelName });
    } catch (e) {
      throw wrap("failed to retrieve channel rollout from database", e);
    }
    if (row === null) return null;
    return {
      id: row.id, channelName: row.channelName, defaultBranchName: row.defaultBranchName,
      rolloutBranchName: row.rolloutBranchName, percentage: row.percentage,
      createdAt: rfc3339(row.createdAt), updatedAt: rfc3339(row.updatedAt),
    };
  }

  updateChannelRolloutPercentage(appId: string, channelName: string, percentage: number): Promise<bigint> {
    return this.engine.queries.updateChannelRolloutPercentage({
      percentage: percentage | 0, appId: toPgUuid(appId), name: channelName,
    });
  }

  deleteChannelRollout(appId: string, channelName: string): Promise<bigint> {
    return this.engine.queries.deleteChannelRollout({ appId: toPgUuid(appId), name: channelName });
  }

  async promoteChannelRollout(appId: string, channelName: string): Promise<bigint> {
    try {
      return await this.engine.withTx(async (q) => {
        const rows = await q.repointChannelToRolloutBranch({ appId: toPgUuid(appId), name: channelName });
        if (rows === 0n) return 0n; // nothing to promote; commit the empty transaction
        await q.deleteChannelRollout({ appId: toPgUuid(appId), name: channelName });
        return rows;
      });
    } catch (e) {
      throw wrap("failed to promote channel rollout", e);
    }
  }

  getChannelRolloutsByBranch(appId: string, branchName: string): Promise<string[]> {
    return this.engine.queries.getChannelRolloutsByBranch({ appId: toPgUuid(appId), name: branchName });
  }

  async getActiveRolloutUpdates(appId: string, branchName: string, runtimeVersion: string): Promise<RolloutUpdate[]> {
    let rows: RolloutUpdateRow[];
    try {
      rows = await this.engine.queries.getActiveRolloutUpdates({
        appId: toPgUuid(appId), name: branchName, version: runtimeVersion,
      });
    } catch (e) {
      throw wrap("failed to retrieve active rollout updates from database", e);
    }
    return rows.map((row) => ({
      updateId: row.id.toString(),
      platform: row.platform,
      percentage: row.rolloutPercentage ?? 0,
      ...(row.controlUpdateId !== null ? { controlUpdateId: row.controlUpdateId.toString() } : {}),
      createdAt: rfc3339(row.createdAt),
    }));
  }

  setUpdateRolloutPercentage(appId: string, branchName: string, runtimeVersion: string, percentage: number): Promise<bigint> {
    return this.engine.queries.setUpdateRolloutPercentage({
      appId: toPgUuid(appId), name: branchName, version: runtimeVersion,
      rolloutPercentage: percentage | 0,
    });
  }

  clearUpdateRollout(appId: string, branchName: string, runtimeVersion: string): Promise<bigint> {
    return this.engine.queries.clearUpdateRollout({
      appId: toPgUuid(appId), name: branchName, version: runtimeVersion,
    });
  }
}
