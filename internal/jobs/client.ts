// Package jobs runs background work on a Postgres-backed job queue.
// Port of internal/jobs/client.go under freeze decision D-10: a
// poll-only TypeScript queue over the same River tables with the same
// observable semantics. No LISTEN/NOTIFY, no leader election: fetch is
// SELECT ... FOR UPDATE SKIP LOCKED on a bounded poll interval,
// periodic single-fire is the river_job unique index rejecting the
// duplicate insert for a period, and stuck running jobs are recovered
// by an atomic claim transition any poller may run. A Go deployment
// and a TS deployment sharing one database enqueue and work each
// other's jobs; during mixed operation periodic firing is owned by
// one side only (the Go leader's inserts carry no period unique key,
// so they do not conflict with a TS insert) — a deployment
// precondition recorded in interface-decisions.md section 9.
//
// The River schema DDL embedded below is the rivermigrate bundle of
// river v0.45.0 (the go.mod pin), applied under the river-migration
// advisory lock by the D-10 release step. Clients assume that step ran.

import { configLogger } from "../../config/config.ts";
import {
  contextError,
  errContextDeadlineExceeded,
  type Engine,
} from "../database/database.ts";
import {
  acquireAdvisoryLock,
  riverMigrationLockId,
} from "../database/postgres/advisory_lock.ts";
import type { Executor } from "../database/postgres/pgdb/runtime.ts";
import {
  decodeBytes,
  decodeInt64,
  decodeTimestamptz,
  encodeTimestamptz,
} from "../database/postgres/pgdb/runtime.ts";
import { sha256 } from "../gostd/crypto_sha256.ts";
import {
  jsonDecode,
  jsonQuote,
  jsonUnmarshal,
} from "../gostd/encoding_json.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import {
  formatDuration,
  formatRFC3339Nano,
  zeroTime,
} from "../gostd/time.ts";
import { strconvParseInt } from "../gostd/strconv.ts";
import { byteLength, stringCompare, stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { errorsAs, errorsIs, PortError } from "../types/errors.ts";

export const errAlreadyRunning = new PortError(
  "a job of this kind is already running for this scope",
  { code: "ErrAlreadyRunning" },
);

// rivertype.ErrNotFound, the sentinel Get/Cancel branch on internally.
export const errJobNotFound = new PortError("not found", {
  code: "ErrNotFound",
});

// queueBsdiff runs the bundle patch jobs. Each one holds two bundles and the
// patch in memory, so the queue stays narrow.
export const queueBsdiff = "bsdiff";

// queueSourcemapIndex runs the source map index jobs. Each one decodes a
// whole map in memory, so one at a time.
export const queueSourcemapIndex = "sourcemap-index";

export const queueDefault = "default";

// rivertype.JobState values, byte-identical to the river_job_state enum.
export type JobState = string;
export const jobStateAvailable: JobState = "available";
export const jobStateCancelled: JobState = "cancelled";
export const jobStateCompleted: JobState = "completed";
export const jobStateDiscarded: JobState = "discarded";
export const jobStatePending: JobState = "pending";
export const jobStateRetryable: JobState = "retryable";
export const jobStateRunning: JobState = "running";
export const jobStateScheduled: JobState = "scheduled";

// rivertype.AttemptError: one failed attempt's record in the errors
// jsonb array. at is bigint Unix nanoseconds (the time.Time scalar).
export class AttemptError {
  at: bigint = zeroTime;
  attempt = 0;
  error = "";
  trace = "";

  constructor(init?: Partial<AttemptError>) {
    Object.assign(this, init);
  }
}

// JobRow is rivertype.JobRow: the persisted properties of a job.
// Times are bigint Unix nanoseconds; encodedArgs/metadata/uniqueKey
// are the raw stored bytes (jsonb normalized by Postgres).
export class JobRow {
  id: bigint = 0n;
  attempt = 0;
  attemptedAt: bigint | null = null;
  attemptedBy: string[] | null = null;
  createdAt: bigint = zeroTime;
  encodedArgs: Uint8Array = utf8Bytes("{}");
  errors: AttemptError[] | null = null;
  finalizedAt: bigint | null = null;
  kind = "";
  maxAttempts = 0;
  metadata: Uint8Array = utf8Bytes("{}");
  priority = 0;
  queue = "";
  state: JobState = jobStateAvailable;
  scheduledAt: bigint = zeroTime;
  tags: string[] | null = null;
  uniqueKey: Uint8Array | null = null;
  uniqueStates: JobState[] | null = null;

  constructor(init?: Partial<JobRow>) {
    Object.assign(this, init);
  }
}

// Job is river.Job[T]: the row plus its decoded args.
export class Job<T> extends JobRow {
  args: T;

  constructor(row: JobRow, args: T) {
    super();
    Object.assign(this, row);
    this.args = args;
  }
}

// UniqueOpts mirrors river.UniqueOpts. byPeriod is a time.Duration
// (bigint nanoseconds); byState defaults to River's default set.
export interface UniqueOpts {
  byArgs?: boolean;
  byPeriod?: bigint;
  byQueue?: boolean;
  byState?: JobState[] | null;
  excludeKind?: boolean;
}

// InsertOpts mirrors river.InsertOpts. scheduledAt is bigint Unix
// nanoseconds; metadata is a JSON object payload.
export interface InsertOpts {
  maxAttempts?: number;
  metadata?: Uint8Array | null;
  pending?: boolean;
  priority?: number;
  queue?: string;
  scheduledAt?: bigint | null;
  tags?: string[] | null;
  uniqueOpts?: UniqueOpts;
}

// JobArgs is what a job kind's args type provides. encodeArgs returns
// Go's json.Marshal of the args struct (field order and key spelling
// are the stored contract a Go worker decodes); uniqueArgKeys lists
// the JSON keys tagged `river:"unique"`, sorted, for the unique-key
// hash — empty or absent means ByArgs hashes the whole encoded args.
export interface JobArgs {
  kind(): string;
  insertOpts?(): InsertOpts;
  encodeArgs(): string;
  uniqueArgKeys?(): string[];
}

// WorkerDefinition is one registered worker: the TS shape of
// river.Worker[T] plus the args decoder the generic parameter carried
// in Go. timeout returns a time.Duration in nanoseconds with River's
// exact semantics: absent or zero means the client default (one
// minute), and a negative value means no timeout at all — the job is
// never rescued either. Every ported worker declares one (D-10).
export interface WorkerDefinition<T = unknown> {
  kind: string;
  timeout?: (job: Job<T>) => bigint;
  decodeArgs: (encodedArgs: Uint8Array) => T;
  work: (ctx: AbortSignal, job: Job<T>) => Promise<void>;
}

// Workers is the registry to add workers to, before Start.
export class Workers {
  private readonly byKind = new Map<string, WorkerDefinition>();

  add<T>(definition: WorkerDefinition<T>): void {
    if (this.byKind.has(definition.kind)) {
      // Go's AddWorker panics on a duplicate registration.
      throw new PortError(
        sprintf("worker for kind %q is already registered", definition.kind),
      );
    }
    this.byKind.set(
      definition.kind,
      definition as WorkerDefinition<unknown>,
    );
  }

  get(kind: string): WorkerDefinition | undefined {
    return this.byKind.get(kind);
  }

  kinds(): string[] {
    return [...this.byKind.keys()];
  }
}

export function addWorker<T>(
  workers: Workers,
  definition: WorkerDefinition<T>,
): void {
  workers.add(definition);
}

// PeriodicSchedule returns the next run instant (bigint Unix
// nanoseconds) given the current one, or null to never run again.
// River's PeriodicInterval is periodicInterval below; a cron schedule
// is any function of this shape, and its returned instant is the
// period bucket the single-fire unique key is computed over.
export type PeriodicSchedule = ((currentNs: bigint) => bigint | null) & {
  // intervalNs is set by periodicInterval so the ticker derives the
  // period bucket from the schedule itself; a separate opts value
  // that disagreed with the schedule was a footgun (the bucket and
  // the tick cadence silently diverged).
  intervalNs?: bigint;
};

export function periodicInterval(intervalNs: bigint): PeriodicSchedule {
  if (intervalNs <= 0n) {
    throw new PortError("periodic interval must be positive");
  }
  const schedule: PeriodicSchedule = (currentNs) => currentNs + intervalNs;
  schedule.intervalNs = intervalNs;
  return schedule;
}

// PeriodicJobConstructor is called each time the schedule triggers; a
// null args result inserts nothing for that period.
export type PeriodicJobConstructor = () => {
  args: JobArgs;
  insertOpts?: InsertOpts;
} | null;

export interface PeriodicJobOpts {
  id?: string;
  runOnStart?: boolean;
  // intervalNs is deprecated: the bucket interval is derived from a
  // periodicInterval schedule. It remains only for cron-style
  // schedules that tick on a fixed grid the function cannot declare;
  // when both are set the schedule's interval wins.
  intervalNs?: bigint;
}

export class PeriodicJob {
  readonly schedule: PeriodicSchedule;
  readonly constructorFn: PeriodicJobConstructor;
  readonly opts: PeriodicJobOpts;

  constructor(
    schedule: PeriodicSchedule,
    constructorFn: PeriodicJobConstructor,
    opts?: PeriodicJobOpts,
  ) {
    this.schedule = schedule;
    this.constructorFn = constructorFn;
    this.opts = opts ?? {};
  }
}

export function newPeriodicJob(
  schedule: PeriodicSchedule,
  constructorFn: PeriodicJobConstructor,
  opts?: PeriodicJobOpts,
): PeriodicJob {
  return new PeriodicJob(schedule, constructorFn, opts);
}

// JobCancelError is rivertype.JobCancelError: a worker returning it
// (via jobCancel) cancels the job instead of retrying it.
export class JobCancelError extends PortError {
  constructor(cause?: unknown) {
    // rivertype.JobCancelError.Error: "JobCancelError: <cause>", with
    // a nil cause printing "<nil>".
    super(
      "JobCancelError: " +
        (cause instanceof Error
          ? cause.message
          : cause === undefined || cause === null
            ? "<nil>"
            : String(cause)),
      { code: "JobCancelError", causes: cause === undefined ? [] : [cause] },
    );
  }
}

export function jobCancel(err: unknown): JobCancelError {
  return new JobCancelError(err);
}

// JobSnoozeError is rivertype.JobSnoozeError: reschedule without
// consuming an attempt. duration is bigint nanoseconds.
export class JobSnoozeError extends PortError {
  readonly duration: bigint;

  constructor(duration: bigint) {
    // rivertype.JobSnoozeError.Error: "JobSnoozeError: <duration>"
    // with Go's time.Duration spelling.
    super("JobSnoozeError: " + formatDuration(duration), {
      code: "JobSnoozeError",
    });
    this.duration = duration;
  }
}

export function jobSnooze(durationNs: bigint): JobSnoozeError {
  return new JobSnoozeError(durationNs);
}

const maxAttemptsDefault = 25;
const priorityDefault = 1;
const jobTimeoutDefaultNs = 60_000_000_000n;
const rescueAfterDefaultNs = 3_600_000_000_000n;
const maxAttemptedBy = 100; // River's maxAttemptedBy
const maxOutputSizeBytes = 32 * 1024 * 1024;
const errJobCancelledRemotely = new JobCancelError(
  new PortError("job cancelled remotely"),
);

// Poll bounds (D-10): at most 1s plus jitter, floor 100ms.
const pollIntervalDefaultMs = 500;
const pollIntervalMinMs = 100;
const pollIntervalMaxMs = 1000;
const rescueIntervalMs = 30_000;
const cleanerIntervalMs = 30_000;
const completedRetentionNs = 24n * 3_600_000_000_000n;
const discardedRetentionNs = 7n * 24n * 3_600_000_000_000n;
// River's scheduler runs every 5s, so a retry/snooze due within that
// window is made available immediately instead of waiting a pass.
const schedulerIntervalNs = 5_000_000_000n;

export interface ClientDeps {
  clock?: Clock;
  // randomFloat is the injected RNG for poll jitter and retry
  // backoff jitter (PORTING.md section 8); [0, 1).
  randomFloat?: () => number;
  pollIntervalMs?: number;
  // clientId lands in attempted_by, as River's client ID does.
  clientId?: string;
  logger?: (format: string, ...args: unknown[]) => void;
  // sleep is the poll timer seam; tests drive the loop by hand
  // through pollOnce instead.
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  // stopTimeoutMs is Go's 30s graceful-stop deadline; tests shrink it.
  stopTimeoutMs?: number;
}

interface PeriodicState {
  job: PeriodicJob;
  nextRunNs: bigint | null;
  started: boolean;
  cronStartupBucketNs: bigint | null;
  // After a failed insert the period is retained (not skipped) and
  // retried once this monotonic deadline passes.
  retryAfterMs: number;
}

interface RunningJob {
  queue: string;
  controller: AbortController;
  done: Promise<void>;
}

// The work-context registry: river.ClientFromContextSafely and
// river.RecordOutput read the client and the metadata-update sink out
// of the worker's context. The TS context is the AbortSignal handed
// to Work, so the association rides a WeakMap keyed by that signal —
// explicit threading, no ambient state (PORTING.md section 7).
// AbortSignal composition does not inherit Go context values; output
// writers use the signal handed to Work.
interface WorkContext {
  client: Client;
  jobId: bigint;
  // The attempt fence jobUpdate verifies: only the attempt that
  // recorded the updates may merge them into the row.
  attempt: number;
  attemptedAt: bigint | null;
  metadataUpdates: Map<string, string>;
}

const workContexts = new WeakMap<AbortSignal, WorkContext>();

export function clientFromContext(ctx: AbortSignal): Client | null {
  return workContexts.get(ctx)?.client ?? null;
}

// recordOutput is river.RecordOutput: outputJson is stored under the
// metadata "output" key when the attempt's row update lands, and
// eagerly by a following jobUpdate (the tracker's persist path).
export function recordOutput(ctx: AbortSignal, outputJson: string): void {
  const work = workContexts.get(ctx);
  if (work === undefined) {
    throw new PortError("RecordOutput must be called within a Worker");
  }
  const bytes = utf8Bytes(outputJson);
  if (bytes.length > maxOutputSizeBytes) {
    throw errorf(
      "output is too large: %d bytes (max %d MB)",
      bytes.length,
      32,
    );
  }
  // Validate it is JSON, as Go's json.Marshal of the value guarantees.
  jsonUnmarshal(bytes);
  work.metadataUpdates.set("output", outputJson);
}

// --- Row codec -------------------------------------------------------

const jobColumns =
  "id, state, attempt, max_attempts, attempted_at, created_at, " +
  "finalized_at, scheduled_at, priority, args, attempted_by, errors, " +
  "kind, metadata, queue, tags, unique_key, unique_states";

function decodeAttemptErrors(value: unknown): AttemptError[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new PortError("cannot scan errors into []AttemptError");
  }
  return value.map((entry) => {
    const raw = decodeBytes(entry);
    if (raw === null) return new AttemptError();
    const decoded = { at: zeroTime, attempt: 0n, error: "", trace: "" };
    jsonDecode(raw, (d) => d.readStruct(decoded, "AttemptError", "rivertype.AttemptError", [
      {
        name: "at",
        decode: (field, target) => { target.at = field.readTime(target.at); },
      },
      {
        name: "attempt",
        decode: (field, target) => { target.attempt = field.readInt64(target.attempt, "int"); },
      },
      {
        name: "error",
        decode: (field, target) => { target.error = field.readString(target.error); },
      },
      {
        name: "trace",
        decode: (field, target) => { target.trace = field.readString(target.trace); },
      },
    ]));
    return new AttemptError({ ...decoded, attempt: Number(decoded.attempt) });
  });
}

function uniqueStatesFromBitmask(value: unknown): JobState[] | null {
  if (value === null || value === undefined) return null;
  // bit(8) arrives as its text form ("10101010") through most
  // executors, but a driver may hand back the numeric value or the
  // raw byte; all three decode to the same state set, MSB first in
  // the order below (River's JobState bit positions).
  const order: JobState[] = [
    jobStateAvailable,
    jobStateCancelled,
    jobStateCompleted,
    jobStateDiscarded,
    jobStatePending,
    jobStateRetryable,
    jobStateRunning,
    jobStateScheduled,
  ];
  let bits: boolean[];
  if (typeof value === "string") {
    bits = order.map((_, i) => value[i] === "1");
  } else if (typeof value === "number" || typeof value === "bigint") {
    const mask = Number(value);
    bits = order.map((_, i) => (mask & (1 << (7 - i))) !== 0);
  } else if (value instanceof Uint8Array) {
    const byte = value[0] ?? 0;
    bits = order.map((_, i) => (byte & (1 << (7 - i))) !== 0);
  } else {
    throw new PortError("cannot scan unique_states into bit(8)");
  }
  return order.filter((_, i) => bits[i]);
}

export function uniqueStatesBitmask(states: JobState[]): number {
  const order: JobState[] = [
    jobStateAvailable,
    jobStateCancelled,
    jobStateCompleted,
    jobStateDiscarded,
    jobStatePending,
    jobStateRetryable,
    jobStateRunning,
    jobStateScheduled,
  ];
  let mask = 0;
  for (const state of states) {
    const index = order.indexOf(state);
    if (index >= 0) mask |= 1 << (7 - index);
  }
  return mask;
}

const uniqueOptsByStateDefault: JobState[] = [
  jobStateAvailable,
  jobStateCompleted,
  jobStatePending,
  jobStateRetryable,
  jobStateRunning,
  jobStateScheduled,
];

function decodeJobRow(row: unknown[]): JobRow {
  const textArray = (value: unknown): string[] | null => {
    if (value === null || value === undefined) return null;
    if (!Array.isArray(value)) {
      throw new PortError("cannot scan array into []string");
    }
    return value.map((entry) => {
      // pgx refuses a NULL element into []string; silently blanking
      // it would fabricate an attempted_by/tags entry.
      if (typeof entry !== "string") {
        throw new PortError("cannot scan NULL into *string");
      }
      return entry;
    });
  };
  const smallint = (value: unknown): number => Number(decodeInt64(value));
  return new JobRow({
    id: decodeInt64(row[0]),
    state: String(row[1]),
    attempt: smallint(row[2]),
    maxAttempts: smallint(row[3]),
    attemptedAt: decodeTimestamptz(row[4]),
    createdAt: decodeTimestamptz(row[5]) ?? zeroTime,
    finalizedAt: decodeTimestamptz(row[6]),
    scheduledAt: decodeTimestamptz(row[7]) ?? zeroTime,
    priority: smallint(row[8]),
    encodedArgs: decodeBytes(row[9]) ?? utf8Bytes("{}"),
    attemptedBy: textArray(row[10]),
    errors: decodeAttemptErrors(row[11]),
    kind: String(row[12]),
    // Exact token bytes require an executor that returns raw JSONB.
    // The shared codec re-encodes values from executors that parse JSONB.
    metadata: decodeBytes(row[13]) ?? utf8Bytes("{}"),
    queue: String(row[14]),
    tags: textArray(row[15]),
    uniqueKey: decodeBytes(row[16]),
    uniqueStates: uniqueStatesFromBitmask(row[17]),
  });
}

// rawJsonObjectEntries scans a JSON object's top level and returns
// each key with the raw byte span of its value, first occurrence
// winning on duplicate keys (gjson's rule, which River's dbunique
// reads args with). Raw spans are what keep a large integer, a
// 1e2 spelling, a string escape, or a nested object's key order
// byte-identical between a Go insert and a TS insert.
function rawJsonObjectEntries(
  json: string,
): Array<{ key: string; rawValue: string }> | null {
  let i = 0;
  const skipWs = () => {
    while (i < json.length && " \t\n\r".includes(json[i])) i++;
  };
  const scanString = (): string | null => {
    if (json[i] !== '"') return null;
    const start = i;
    i++;
    while (i < json.length) {
      if (json[i] === "\\") i += 2;
      else if (json[i] === '"') {
        i++;
        return json.slice(start, i);
      } else i++;
    }
    return null;
  };
  const scanValue = (): string | null => {
    skipWs();
    const start = i;
    const ch = json[i];
    if (ch === '"') {
      return scanString() === null ? null : json.slice(start, i);
    }
    if (ch === "{" || ch === "[") {
      const open = ch;
      const close = ch === "{" ? "}" : "]";
      let depth = 0;
      while (i < json.length) {
        const c = json[i];
        if (c === '"') {
          if (scanString() === null) return null;
          continue;
        }
        if (c === open) depth++;
        else if (c === close) {
          depth--;
          if (depth === 0) {
            i++;
            return json.slice(start, i);
          }
        }
        i++;
      }
      return null;
    }
    while (i < json.length && !" \t\n\r,}]".includes(json[i])) i++;
    return i > start ? json.slice(start, i) : null;
  };
  skipWs();
  if (json[i] !== "{") return null;
  i++;
  const entries: Array<{ key: string; rawValue: string }> = [];
  const seen = new Set<string>();
  skipWs();
  if (json[i] === "}") return entries;
  for (;;) {
    skipWs();
    const rawKey = scanString();
    if (rawKey === null) return null;
    let key: string;
    try {
      key = JSON.parse(rawKey) as string;
    } catch {
      return null;
    }
    skipWs();
    if (json[i] !== ":") return null;
    i++;
    const rawValue = scanValue();
    if (rawValue === null) return null;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({ key, rawValue });
    }
    skipWs();
    if (json[i] === ",") {
      i++;
      continue;
    }
    if (json[i] === "}") return entries;
    return null;
  }
}

// uniqueArgsFragment is the &args= value: the unique-tagged subset
// (dotted keys are nested paths, sjson-style) or the whole args with
// top-level keys sorted, raw value bytes preserved either way. When
// a tagged subset selects no field, River hashes "&args=" with nothing
// after it. An untagged empty object contributes "&args={}".
// Paths follow the fixed struct tags of the ported job kinds. This
// parser handles object traversal, without GJSON's selectors or array paths.
function uniqueArgsFragment(
  encodedArgs: string,
  uniqueArgKeys: string[],
): string {
  const entries = rawJsonObjectEntries(encodedArgs);
  if (entries === null) return "";
  if (uniqueArgKeys.length === 0) {
    const sorted = [...entries].sort((a, b) => stringCompare(a.key, b.key));
    return (
      "{" +
      sorted.map((e) => `${jsonQuote(e.key)}:${e.rawValue}`).join(",") +
      "}"
    );
  }
  // Nested tree of raw leaves, insertion-ordered by sorted key path.
  type Node = Map<string, Node | string>;
  const root: Node = new Map();
  let found = false;
  for (const path of [...uniqueArgKeys].sort(stringCompare)) {
    const segments = path.split(".");
    let level = entries;
    let raw: string | null = null;
    for (let depth = 0; depth < segments.length; depth++) {
      const entry = level.find((e) => e.key === segments[depth]);
      if (entry === undefined) {
        raw = null;
        break;
      }
      if (depth === segments.length - 1) {
        raw = entry.rawValue;
      } else {
        const nested = rawJsonObjectEntries(entry.rawValue);
        if (nested === null) {
          raw = null;
          break;
        }
        level = nested;
      }
    }
    if (raw === null) continue;
    found = true;
    let node = root;
    for (let depth = 0; depth < segments.length - 1; depth++) {
      const existing = node.get(segments[depth]);
      if (existing instanceof Map) {
        node = existing;
      } else {
        const child: Node = new Map();
        node.set(segments[depth], child);
        node = child;
      }
    }
    node.set(segments[segments.length - 1], raw);
  }
  if (!found) return "";
  const encodeNode = (node: Node): string =>
    "{" +
    [...node.entries()]
      .map(
        ([key, value]) =>
          `${jsonQuote(key)}:${typeof value === "string" ? value : encodeNode(value)}`,
      )
      .join(",") +
    "}";
  return encodeNode(root);
}

// buildUniqueKeyString mirrors river's dbunique: &kind=, &args= (the
// unique-tagged subset or the whole args, keys sorted, raw bytes),
// &period= (scheduled instant truncated to the period, RFC3339),
// &queue=; the stored key is the SHA-256 of that string.
// Byte-identical keys are what let a Go insert and a TS insert
// collide on the same index.
export function buildUniqueKeyString(
  uniqueOpts: UniqueOpts,
  kind: string,
  encodedArgs: string,
  uniqueArgKeys: string[],
  queue: string,
  scheduledAtNs: bigint,
  periodic?: { bucketNs: bigint; cronStartup: boolean },
): string {
  let out = "";
  if (!uniqueOpts.excludeKind) {
    out += "&kind=" + kind;
  }
  if (uniqueOpts.byArgs) {
    out += "&args=" + uniqueArgsFragment(encodedArgs, uniqueArgKeys);
  }
  if (periodic !== undefined) {
    out += (periodic.cronStartup ? "&startup=" : "&period=") +
      formatRFC3339Nano(periodic.bucketNs);
  } else if (uniqueOpts.byPeriod !== undefined && uniqueOpts.byPeriod !== 0n) {
    const period = uniqueOpts.byPeriod;
    // Go's time.Truncate counts from the zero time, not the Unix
    // epoch; periods that do not divide a day land differently.
    const sinceZero = scheduledAtNs - zeroTime;
    const lower = scheduledAtNs - (((sinceZero % period) + period) % period);
    // Go formats time.RFC3339 (seconds, UTC offset of the scheduled
    // instant's location; inserts here are UTC instants).
    const nano = formatRFC3339Nano(lower);
    const dot = nano.indexOf(".");
    out += "&period=" + (dot === -1 ? nano : nano.slice(0, dot) + "Z");
  }
  if (uniqueOpts.byQueue) {
    out += "&queue=" + queue;
  }
  return out;
}

export function uniqueKeyFor(
  uniqueOpts: UniqueOpts,
  kind: string,
  encodedArgs: string,
  uniqueArgKeys: string[],
  queue: string,
  scheduledAtNs: bigint,
): Uint8Array {
  return sha256(
    utf8Bytes(
      buildUniqueKeyString(
        uniqueOpts,
        kind,
        encodedArgs,
        uniqueArgKeys,
        queue,
        scheduledAtNs,
      ),
    ),
  );
}

function uniqueOptsIsEmpty(opts: UniqueOpts | undefined): boolean {
  // River's isEmpty ignores ExcludeKind: excludeKind alone is not a
  // unique constraint at all.
  return (
    opts === undefined ||
    (!opts.byArgs &&
      (opts.byPeriod === undefined || opts.byPeriod === 0n) &&
      !opts.byQueue &&
      (opts.byState === undefined || opts.byState === null))
  );
}

const allJobStates: JobState[] = [
  jobStateAvailable,
  jobStateCancelled,
  jobStateCompleted,
  jobStateDiscarded,
  jobStatePending,
  jobStateRetryable,
  jobStateRunning,
  jobStateScheduled,
];

// validateUniqueOpts is River's insert-time validation, with its
// exact error strings.
export function validateUniqueOpts(opts: UniqueOpts): void {
  if (uniqueOptsIsEmpty(opts)) return;
  if (
    opts.byPeriod !== undefined &&
    opts.byPeriod !== 0n &&
    opts.byPeriod < 1_000_000_000n
  ) {
    throw new PortError(
      "UniqueOpts.ByPeriod should not be less than 1 second",
    );
  }
  if (opts.byState !== undefined && opts.byState !== null) {
    for (const state of opts.byState) {
      if (!allJobStates.includes(state)) {
        throw new PortError(
          sprintf("UniqueOpts.ByState contains invalid state %q", state),
        );
      }
    }
    if (opts.byState.length > 0) {
      const required: JobState[] = [
        jobStateAvailable,
        jobStatePending,
        jobStateRunning,
        jobStateScheduled,
      ];
      const missing = required.filter(
        (state) => !(opts.byState as JobState[]).includes(state),
      );
      if (missing.length > 0) {
        throw new PortError(
          "UniqueOpts.ByState must contain all required states, missing: " +
            missing.join(", "),
        );
      }
    }
  }
}

// nextRetryNs is River's default retry policy: errorCount^4 seconds
// with +/-10% jitter, capped at the maximum duration. errorCount is
// the number of recorded errors plus this failure.
export function nextRetryNs(
  nowNs: bigint,
  errorCount: number,
  randomFloat: () => number,
): bigint {
  const maxDuration = 2n ** 63n - 1n;
  const maxDurationSeconds = Number(maxDuration) / 1e9;
  let retrySeconds = Math.min(errorCount ** 4, maxDurationSeconds);
  if (retrySeconds !== maxDurationSeconds) {
    retrySeconds += retrySeconds * (randomFloat() * 0.2 - 0.1);
    retrySeconds = Math.min(retrySeconds, maxDurationSeconds);
  }
  // Saturate before conversion. River's float-to-duration conversion at
  // the cap can overflow on Go; a TS retry must still be in the future.
  const retryNs = BigInt(Math.trunc(retrySeconds * 1e9));
  return nowNs + (retryNs > maxDuration ? maxDuration : retryNs);
}

function attemptErrorJson(error: AttemptError): string {
  return (
    `{"at":${jsonQuote(formatRFC3339Nano(error.at))},` +
    `"attempt":${error.attempt},"error":${jsonQuote(error.error)},` +
    `"trace":${jsonQuote(error.trace)}}`
  );
}

function byteaParam(bytes: Uint8Array | null): string | null {
  if (bytes === null) return null;
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return "\\x" + hex;
}

function defaultClientId(clock: Clock): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const suffix = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const stamp = formatRFC3339Nano(clock.nowWallNs())
    .replace(/[-:]/g, "_")
    .replace(".", "_")
    .replace(/Z$/, "");
  return `ts-jobs_${stamp}_${suffix}`;
}

// --- Client ----------------------------------------------------------

export class Client {
  private readonly executor: Executor;
  private readonly workersInternal = new Workers();
  private readonly periodic: PeriodicState[] = [];
  private readonly clock: Clock;
  private readonly randomFloat: () => number;
  private readonly pollIntervalMs: number;
  private readonly clientId: string;
  private readonly log: (format: string, ...args: unknown[]) => void;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly queueMaxWorkers = new Map<string, number>([
    [queueDefault, 10],
    [queueBsdiff, 2],
    [queueSourcemapIndex, 1],
  ]);
  private readonly running = new Map<bigint, RunningJob>();
  private readonly stopTimeoutMs: number;
  private initialized = false;
  private workParent: AbortSignal | null = null;
  private stopDrain: Promise<void> | null = null;
  private stopController: AbortController | null = null;
  private loopDone: Promise<void> | null = null;
  private lastRescueMs: number | null = null;
  private lastCleanMs: number | null = null;
  // The in-flight cycle, resolving to the jobs that cycle started
  // (their done promises) so an external runner coalescing onto it
  // can still wait for exactly those jobs.
  private polling: Promise<Array<Promise<void>>> | null = null;

  constructor(executor: Executor, deps?: ClientDeps) {
    this.executor = executor;
    this.clock = deps?.clock ?? systemClock;
    this.randomFloat = deps?.randomFloat ?? (() => {
      const bytes = crypto.getRandomValues(new Uint8Array(4));
      const value =
        (bytes[0] * 0x1000000 + bytes[1] * 0x10000 + bytes[2] * 0x100 + bytes[3]) /
        0x100000000;
      return value;
    });
    this.pollIntervalMs = Math.min(
      pollIntervalMaxMs,
      Math.max(pollIntervalMinMs, deps?.pollIntervalMs ?? pollIntervalDefaultMs),
    );
    // River's client ID is hostname + start timestamp so attempted_by
    // identifies the replica; a fixed string would make every TS
    // replica indistinguishable. No hostname on edge runtimes, so a
    // random suffix carries the uniqueness.
    this.clientId = deps?.clientId ?? defaultClientId(this.clock);
    this.stopTimeoutMs = deps?.stopTimeoutMs ?? 30_000;
    this.log =
      deps?.logger ??
      ((format, ...args) => configLogger().printf(format, ...args));
    this.sleepFn =
      deps?.sleep ??
      ((ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, ms);
          signal.addEventListener("abort", finish, { once: true });
        }));
  }

  // workers is the registry to add workers to, before Start. (Go's
  // field/method collision: the method keeps the mechanical name, the
  // field is workersInternal — PORTING.md section 1 collision rule b.)
  workers(): Workers {
    return this.workersInternal;
  }

  // addPeriodic schedules a job, before Start. Every scheduler may
  // tick; the river_job unique index admits exactly one insert per
  // period (D-10), so there is no leader to elect.
  addPeriodic(job: PeriodicJob): void {
    const id = job.opts.id;
    if (
      id !== undefined &&
      id !== "" &&
      this.periodic.some((state) => state.job.opts.id === id)
    ) {
      throw new PortError(
        sprintf("periodic job with ID already registered: %s", id),
      );
    }
    this.periodic.push({
      job,
      nextRunNs: null,
      started: false,
      cronStartupBucketNs: null,
      retryAfterMs: 0,
    });
  }

  async start(ctx: AbortSignal): Promise<void> {
    if (ctx.aborted) {
      throw errorf("failed to start the river client: %w", contextError(ctx));
    }
    if (this.loopDone !== null) {
      throw errorf(
        "failed to start the river client: %w",
        new PortError("client already started"),
      );
    }
    // D-10: migrations are a separate release step. The first poll checks
    // connectivity, so a DB failure here is logged by the poller. A client
    // with an empty registry can still enqueue for workers on another host.
    this.initialized = true;
    this.workParent = ctx;
    this.stopController = new AbortController();
    const loopSignal = AbortSignal.any([ctx, this.stopController.signal]);
    this.loopDone = this.pollLoop(loopSignal).catch((err: unknown) => {
      this.log("[jobs] poll loop stopped: %v", err);
    });
    this.log("🛠️  [JOBS] River job client started");
  }

  // startEnqueueOnly is the edge-host shape (D-10): request paths
  // enqueue, execution happens when the platform cron invokes
  // pollOnce as the external runner. No poll loop is started — an
  // edge isolate cannot hold one — but enqueue is enabled exactly
  // as after start, and pollOnce cycles run the registered workers.
  startEnqueueOnly(ctx: AbortSignal): void {
    if (ctx.aborted) {
      throw errorf("failed to start the river client: %w", contextError(ctx));
    }
    if (this.initialized) {
      throw errorf(
        "failed to start the river client: %w",
        new PortError("client already started"),
      );
    }
    this.initialized = true;
    this.workParent = ctx;
    this.stopController = new AbortController();
    this.log("🛠️  [JOBS] River job client started (enqueue-only)");
  }

  // Go passes a 30s wait deadline to Stop with SoftStopTimeout unset.
  // Expiring the wait logs the deadline and leaves the drain in progress.
  // The Start signal is separate and can still interrupt work.
  async stop(): Promise<void> {
    if (!this.initialized) return;
    this.stopController?.abort();
    this.stopDrain ??= this.drain();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), this.stopTimeoutMs);
    });
    try {
      if (await Promise.race([this.stopDrain.then(() => false), timedOut])) {
        this.log(
          "[jobs] river client did not stop cleanly: %v",
          errContextDeadlineExceeded,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async drain(): Promise<void> {
    await Promise.allSettled([this.loopDone, this.polling]);
    // A fetch already in flight can claim work after Stop begins.
    await Promise.allSettled([...this.running.values()].map((job) => job.done));
    this.loopDone = null;
    this.workParent = null;
    this.stopDrain = null;
  }

  // enqueue inserts args as a job; errAlreadyRunning when a unique
  // constraint skipped the insert.
  async enqueue(ctx: AbortSignal, args: JobArgs): Promise<string> {
    if (!this.initialized) {
      throw errNotSupportedInStatelessMode;
    }
    let inserted;
    try {
      inserted = await this.insert(ctx, args, undefined);
    } catch (err) {
      throw errorf("failed to enqueue the job: %w", err);
    }
    if (inserted.uniqueSkippedAsDuplicate) {
      throw errAlreadyRunning;
    }
    return inserted.job.id.toString();
  }

  // insert is the raw insert enqueue and the periodic ticker share;
  // insertOpts override the args' own InsertOpts, as River's do.
  async insert(
    ctx: AbortSignal,
    args: JobArgs,
    insertOpts: InsertOpts | undefined,
    periodic?: { bucketNs: bigint; cronStartup: boolean },
  ): Promise<{ job: JobRow; uniqueSkippedAsDuplicate: boolean }> {
    let encodedArgs: string;
    try {
      encodedArgs = args.encodeArgs();
    } catch (err) {
      throw errorf("error marshaling args to JSON: %w", err);
    }
    // D-10 permits insert-only deployments and worker registries split
    // across deployments, so an insert need not have a local worker.
    const jobInsertOpts = args.insertOpts?.() ?? {};
    const opts = insertOpts ?? {};
    const nowNs = this.clock.nowWallNs();
    const maxAttempts =
      opts.maxAttempts || jobInsertOpts.maxAttempts || maxAttemptsDefault;
    const priority =
      opts.priority || jobInsertOpts.priority || priorityDefault;
    const queue = opts.queue || jobInsertOpts.queue || queueDefault;
    if (byteLength(queue) > 64) {
      throw new PortError("queue name cannot be longer than 64 characters");
    }
    if (!/^[a-z0-9]+(?:[_|-][a-z0-9]+)*$/.test(queue)) {
      throw errorf(
        "queue name is invalid, expected letters and numbers separated by underscores or hyphens: %q",
        queue,
      );
    }
    const tags = opts.tags ?? jobInsertOpts.tags ?? [];
    for (const tag of tags) {
      if (byteLength(tag) > 255) {
        throw new PortError("tags should be a maximum of 255 characters long");
      }
      if (!/^\w[\w-]+\w$/.test(tag)) {
        throw new PortError(String.raw`tags should match regex \A[\w][\w\-]+[\w]\z`);
      }
    }
    if (priority < 1 || priority > 4) {
      throw new PortError("priority must be between 1 and 4");
    }
    let uniqueOpts = opts.uniqueOpts;
    if (uniqueOptsIsEmpty(uniqueOpts)) uniqueOpts = jobInsertOpts.uniqueOpts;
    const scheduledAtNs =
      opts.scheduledAt ?? jobInsertOpts.scheduledAt ?? null;
    let state: JobState =
      scheduledAtNs !== null && periodic === undefined
        ? jobStateScheduled
        : jobStateAvailable;
    if (opts.pending) state = jobStatePending;
    let uniqueKey: Uint8Array | null = null;
    let uniqueStatesMask = 0;
    if (!uniqueOptsIsEmpty(uniqueOpts)) {
      const resolved = uniqueOpts as UniqueOpts;
      validateUniqueOpts(resolved);
      const uniqueArgKeys = args.uniqueArgKeys?.() ?? [];
      // River computes the ordinary key before it applies ScheduledAt.
      uniqueKey = sha256(utf8Bytes(buildUniqueKeyString(
        resolved, args.kind(), encodedArgs, uniqueArgKeys, queue, nowNs, periodic,
      )));
      uniqueStatesMask = uniqueStatesBitmask(
        resolved.byState && resolved.byState.length > 0
          ? resolved.byState
          : uniqueOptsByStateDefault,
      );
    }
    const metadata =
      opts.metadata && opts.metadata.length > 0
        ? stringFromUtf8(opts.metadata)
        : "{}";
    const result = await this.executor.query(
      `INSERT INTO river_job (
           args, created_at, kind, max_attempts, metadata, priority,
           queue, scheduled_at, state, tags, unique_key, unique_states
         ) VALUES (
           $1::jsonb, coalesce($2::timestamptz, now()), $3, $4::smallint,
           $5::jsonb, $6::smallint, $7, coalesce($8::timestamptz, now()),
           $9::river_job_state, $10::varchar(255)[], $11::bytea,
           nullif($12::integer, 0)::bit(8)
         )
         ON CONFLICT (unique_key)
           WHERE unique_key IS NOT NULL
             AND unique_states IS NOT NULL
             AND river_job_state_in_bitmask(unique_states, state)
           -- River's DO UPDATE SET kind = EXCLUDED.kind would let an
           -- excludeKind unique insert rewrite the existing row's
           -- kind; the self-assignment keeps the conflict row (and
           -- the xmax duplicate signal) without mutating it.
           DO UPDATE SET kind = river_job.kind
         RETURNING ${jobColumns}, (xmax <> 0) AS unique_skipped_as_duplicate`,
      [
        encodedArgs,
        // created_at/scheduled_at default to the database clock,
        // as River's insert does; the local clock picks the ordinary
        // unique period bucket.
        null,
        args.kind(),
        maxAttempts,
        metadata,
        priority,
        queue,
        scheduledAtNs === null ? null : encodeTimestamptz(scheduledAtNs),
        state,
        tags,
        byteaParam(uniqueKey),
        uniqueStatesMask,
      ],
      ctx,
    );
    const row = result.rows[0];
    return {
      job: decodeJobRow(row),
      uniqueSkippedAsDuplicate: row[18] === true,
    };
  }

  async get(ctx: AbortSignal, jobId: string): Promise<JobRow | null> {
    if (!this.initialized) return null;
    let id: bigint;
    try {
      id = strconvParseInt(jobId, 10, 64);
    } catch {
      return null;
    }
    try {
      const result = await this.executor.query(
        `SELECT ${jobColumns} FROM river_job WHERE id = $1::bigint LIMIT 1`,
        [id.toString()],
        ctx,
      );

      if (result.rows.length === 0) return null;
      return decodeJobRow(result.rows[0]);
    } catch (err) {
      if (errorsIs(err, errJobNotFound)) return null;
      throw errorf("failed to read the job: %w", err);
    }
  }

  // latestByArg returns the newest job of the kind whose args carry the value
  // at the key, or nil.
  async latestByArg(
    ctx: AbortSignal,
    kind: string,
    argKey: string,
    argValue: string,
  ): Promise<JobRow | null> {
    if (!this.initialized) return null;
    try {
      const result = await this.executor.query(
        `SELECT ${jobColumns} FROM river_job
         WHERE kind = $1 AND args->>$2 = $3
         ORDER BY id DESC LIMIT 1`,
        [kind, argKey, argValue],
        ctx,
      );

      if (result.rows.length === 0) return null;
      return decodeJobRow(result.rows[0]);
    } catch (err) {
      throw errorf("failed to list the scope's jobs: %w", err);
    }
  }

  // cancel stops a job: immediately when it still waits, at its next context
  // check when it runs. False means the job is unknown.
  async cancel(ctx: AbortSignal, jobId: string): Promise<boolean> {
    if (!this.initialized) return false;
    let id: bigint;
    try {
      id = strconvParseInt(jobId, 10, 64);
    } catch {
      return false;
    }
    const nowNs = this.clock.nowWallNs();
    let result;
    try {
      // River's JobCancel, pg_notify included: a Go worker sharing
      // the database listens on <schema>.river_control and cancels
      // the running job's context from the payload; a TS worker
      // learns of it from the metadata stamp the poll loop checks
      // (D-10). A finalized job is neither updated nor notified.
      result = await this.executor.query(
        `WITH updated AS (
           UPDATE river_job SET
             state = CASE WHEN state = 'running' THEN state
                          ELSE 'cancelled'::river_job_state END,
             finalized_at = CASE WHEN state = 'running' THEN finalized_at
                                 ELSE $2::timestamptz END,
             metadata = jsonb_set(metadata, '{cancel_attempted_at}'::text[],
                                  $3::jsonb, true)
           WHERE id = $1::bigint
             AND state NOT IN ('cancelled', 'completed', 'discarded')
             AND finalized_at IS NULL
           RETURNING id, queue
         )
         SELECT id,
           pg_notify(
             concat(coalesce(current_schema(), ''), '.', 'river_control'),
             json_build_object(
               'action', 'cancel', 'job_id', id, 'queue', queue)::text)
         FROM updated`,
        [
          id.toString(),
          encodeTimestamptz(nowNs),
          jsonQuote(formatRFC3339Nano(nowNs)),
        ],
        ctx,
      );
      if (result.rows.length === 0) {
        // Already finalized or unknown: River returns the row either
        // way and ErrNotFound only when no row exists.
        const existing = await this.executor.query(
          "SELECT id FROM river_job WHERE id = $1::bigint LIMIT 1",
          [id.toString()],
          ctx,
        );
        if (existing.rows.length === 0) return false;
      }
    } catch (err) {
      if (errorsIs(err, errJobNotFound)) return false;
      throw errorf("failed to cancel the job: %w", err);
    }
    return true;
  }

  // jobUpdate merges the work context's recorded metadata updates
  // (recordOutput) into the row, River's JobUpdate with empty params
  // as the tracker calls it. Ownership is verified: only the running
  // attempt that recorded the updates may merge them, so a zombie
  // attempt (rescued and retried elsewhere) cannot overwrite the
  // live attempt's output.
  async jobUpdate(
    ctx: AbortSignal,
    jobId: bigint,
    _params: Record<string, never>,
  ): Promise<JobRow> {
    const work = workContexts.get(ctx);
    if (work === undefined || work.client !== this) {
      throw new PortError("JobUpdate must be called within a Worker");
    }
    if (work.jobId !== jobId) {
      throw new PortError(
        sprintf(
          "JobUpdate for job %d from the work context of job %d",
          jobId,
          work.jobId,
        ),
      );
    }
    const updates = work.metadataUpdates;
    const merge =
      updates !== undefined && updates.size > 0
        ? "{" +
          [...updates.entries()]
            .map(([key, value]) => `${jsonQuote(key)}:${value}`)
            .join(",") +
          "}"
        : null;
    const result = await this.executor.query(
      `UPDATE river_job SET
         metadata = CASE WHEN $2::jsonb IS NULL THEN metadata
                         ELSE metadata || $2::jsonb END
       WHERE id = $1::bigint AND state = 'running'
         AND attempt = $3::smallint
         AND attempted_at IS NOT DISTINCT FROM $4::timestamptz
       RETURNING ${jobColumns}`,
      [
        jobId.toString(),
        merge,
        work.attempt,
        work.attemptedAt === null
          ? null
          : encodeTimestamptz(work.attemptedAt),
      ],
      ctx,
    );
    if (result.rows.length === 0) throw errJobNotFound;
    return decodeJobRow(result.rows[0]);
  }

  // pollOnce is one fetch cycle: schedule due jobs, tick periodics,
  // rescue stuck jobs (at most every 30s), then fetch and start work
  // up to each queue's free slots. Exported for tests and for an
  // external runner invoked by platform cron on edge deployments
  // (D-10: edge request paths enqueue only).
  //
  // By default the cycle resolves once work is started, not done:
  // the in-process poll loop must keep cycling while jobs run. An
  // external runner passes waitForJobs, because its invocation is
  // the only thing keeping the isolate alive — resolving after
  // start would let the platform freeze or kill the invocation
  // with jobs mid-flight, leaving rows claimed but unfinished until
  // the rescuer reclaims them. With waitForJobs the cycle resolves
  // only after every job this cycle started has finished (done
  // includes finalizing the row). Jobs started by earlier cycles
  // are not awaited; they belong to that invocation. A job that
  // never finishes bounds the wait only through its own timeout
  // (River default one minute), as in-process.
  async pollOnce(
    ctx: AbortSignal,
    opts?: { waitForJobs?: boolean },
  ): Promise<void> {
    // Re-entry guard: the loop and an external cron runner must not
    // run two cycles at once — fetch is SKIP LOCKED-safe, but the
    // per-queue free-slot accounting is not, and overlapping cycles
    // would start more jobs than maxWorkers allows. A concurrent
    // call coalesces onto the in-flight cycle instead of dropping,
    // and a waiting caller still waits for that cycle's jobs.
    let cycle = this.polling;
    if (cycle === null) {
      if (ctx.aborted || this.stopController?.signal.aborted || this.workParent?.aborted) return;
      cycle = this.pollCycle(ctx);
      this.polling = cycle;
      const clear = (): void => {
        if (this.polling === cycle) this.polling = null;
      };
      void cycle.then(clear, clear);
    }
    const started = await cycle;
    if (opts?.waitForJobs) {
      await Promise.allSettled(started);
    }
  }

  private async pollCycle(ctx: AbortSignal): Promise<Array<Promise<void>>> {
    const started: Array<Promise<void>> = [];
    await this.scheduleDue(ctx);
    await this.tickPeriodic(ctx);
    await this.maybeRescue(ctx);
    await this.maybeClean(ctx);
    await this.checkRunningCancels(ctx);
    for (const [queue, maxWorkers] of this.queueMaxWorkers) {
      if (ctx.aborted || this.stopController?.signal.aborted || this.workParent?.aborted) break;
      const runningInQueue = [...this.running.values()].filter(
        (job) => job.queue === queue,
      ).length;
      const free = maxWorkers - runningInQueue;
      if (free <= 0) continue;
      const fetched = await this.fetchAvailable(ctx, queue, free);
      for (const row of fetched) {
        started.push(this.startJob(row).done);
      }
    }
    return started;
  }

  // maybeClean is River's cleaner: completed/cancelled rows are
  // deleted 24h after finalization, discarded rows after 7 days, in
  // bounded batches. Any poller may run it; the DELETE is idempotent
  // under concurrency.
  private async maybeClean(ctx: AbortSignal): Promise<void> {
    const nowMs = Number(this.clock.nowMonotonicNs() / 1_000_000n);
    if (
      this.lastCleanMs !== null &&
      nowMs - this.lastCleanMs < cleanerIntervalMs
    ) {
      return;
    }
    this.lastCleanMs = nowMs;
    const nowNs = this.clock.nowWallNs();
    for (let batch = 0; batch < 10; batch++) {
      const result = await this.executor.query(
        `DELETE FROM river_job
         WHERE id IN (
           SELECT id FROM river_job
           WHERE (state IN ('completed', 'cancelled')
                    AND finalized_at < $1::timestamptz)
              OR (state = 'discarded'
                    AND finalized_at < $2::timestamptz)
           ORDER BY finalized_at
           LIMIT 1000
         )`,
        [
          encodeTimestamptz(nowNs - completedRetentionNs),
          encodeTimestamptz(nowNs - discardedRetentionNs),
        ],
        ctx,
      );
      if (result.rowCount < 1000) break;
    }
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.pollOnce(signal);
      } catch (err) {
        if (!signal.aborted) {
          this.log("[jobs] poll cycle failed: %v", err);
        }
      }
      if (signal.aborted) break;
      const jitter = 1 + (this.randomFloat() * 0.4 - 0.2);
      await this.sleepFn(this.pollIntervalMs * jitter, signal);
    }
  }

  // scheduleDue moves retryable/scheduled jobs whose time has come to
  // available; a job whose unique key now conflicts with a live row
  // is discarded with River's scheduler metadata stamp.
  private async scheduleDue(ctx: AbortSignal): Promise<void> {
    const nowNs = this.clock.nowWallNs();
    await this.executor.query(
      `WITH due AS (
         SELECT id, unique_key, unique_states, priority, scheduled_at
         FROM river_job
         WHERE state IN ('retryable', 'scheduled')
           AND scheduled_at <= $1::timestamptz
         ORDER BY priority, scheduled_at, id
         LIMIT 1000
         FOR UPDATE SKIP LOCKED
       ),
       ranked AS (
         SELECT *,
           CASE WHEN unique_key IS NOT NULL AND unique_states IS NOT NULL
                THEN ROW_NUMBER() OVER (
                  PARTITION BY unique_key
                  ORDER BY priority, scheduled_at, id)
                ELSE NULL END AS row_num
         FROM due
       ),
       conflicts AS (
         SELECT river_job.unique_key
         FROM river_job
         JOIN ranked ON river_job.unique_key = ranked.unique_key
           AND river_job.id <> ranked.id
         WHERE river_job.unique_key IS NOT NULL
           AND river_job.unique_states IS NOT NULL
           AND river_job_state_in_bitmask(river_job.unique_states, river_job.state)
       ),
       updates AS (
         SELECT ranked.id,
           CASE WHEN ranked.row_num IS NULL
                  THEN 'available'::river_job_state
                WHEN EXISTS (SELECT 1 FROM conflicts
                             WHERE conflicts.unique_key = ranked.unique_key)
                  THEN 'discarded'::river_job_state
                WHEN ranked.row_num = 1
                  THEN 'available'::river_job_state
                ELSE 'discarded'::river_job_state END AS new_state
         FROM ranked
       )
       UPDATE river_job SET
         state = updates.new_state,
         finalized_at = CASE WHEN updates.new_state = 'discarded'
                             THEN $1::timestamptz ELSE finalized_at END,
         metadata = CASE WHEN updates.new_state = 'discarded'
                         THEN metadata || '{"unique_key_conflict": "scheduler_discarded"}'::jsonb
                         ELSE metadata END
       FROM updates
       WHERE river_job.id = updates.id`,
      [encodeTimestamptz(nowNs)],
      ctx,
    );
  }

  private async tickPeriodic(ctx: AbortSignal): Promise<void> {
    const nowNs = this.clock.nowWallNs();
    const nowMs = Number(this.clock.nowMonotonicNs() / 1_000_000n);
    for (const state of this.periodic) {
      const intervalNs = state.job.schedule.intervalNs ?? state.job.opts.intervalNs;
      const interval = intervalNs !== undefined && intervalNs > 0n ? intervalNs : null;
      const bucketStart = (instant: bigint) =>
        interval === null ? instant : instant - ((instant % interval) + interval) % interval;
      const nextRun = () =>
        interval === null ? state.job.schedule(nowNs) : bucketStart(nowNs) + interval;
      if (!state.started) {
        state.started = true;
        if (state.job.opts.runOnStart && interval === null) {
          // A cron startup has no scheduled instant of its own. Deduplicate
          // it by the next scheduled instant in a separate key namespace,
          // so the regular tick at that instant can still fire.
          state.cronStartupBucketNs = nextRun() ?? zeroTime;
        }
        state.nextRunNs = state.job.opts.runOnStart ? nowNs : nextRun();
      }
      if (state.nextRunNs === null || nowNs < state.nextRunNs) continue;
      if (nowMs < state.retryAfterMs) continue;
      const bucketNs = bucketStart(state.nextRunNs);
      // Divergence (D-10, intentional): interval ticks align to Unix
      // epoch buckets and cron ticks use the exact scheduled instant. Rows
      // carry all-state uniqueness and scheduled_at pinned to the tick
      // (cron startup jobs use their immediate start time).
      // Mixed operation requires one periodic owner. A scheduler delayed
      // past retention can re-fire a bucket whose row the cleaner deleted.
      // A failed insert retains its bucket for retry. After success or a
      // declined constructor, resume the schedule from now without replay.
      try {
        const constructed = state.job.constructorFn();
        if (constructed !== null) {
          await this.insert(ctx, constructed.args, {
            ...constructed.insertOpts,
            scheduledAt: bucketNs,
            uniqueOpts: {
              byArgs: true,
              byState: allJobStates,
            },
          }, {
            bucketNs: state.cronStartupBucketNs ?? bucketNs,
            cronStartup: state.cronStartupBucketNs !== null,
          });
        }
      } catch (err) {
        // The period is retained, not skipped: nextRunNs stays, and
        // the insert retries after a bounded backoff. A unique-skip
        // is not an error here — insert returns the existing row.
        state.retryAfterMs = nowMs + rescueIntervalMs;
        this.log("[jobs] periodic job insert failed: %v", err);
        continue;
      }
      state.nextRunNs = nextRun();
      state.cronStartupBucketNs = null;
      state.retryAfterMs = 0;
    }
  }

  // maybeRescue recovers stuck running jobs, River's rescuer
  // transitions claimable by any poller: rows running past the 1h
  // stuck horizon whose worker timeout has also elapsed move to
  // retryable with the next-retry backoff, or discarded at max
  // attempts, appending the rescue error and bumping
  // river:rescue_count. A negative worker timeout means the job is
  // never rescued; zero means the client default. An unregistered
  // kind is discarded immediately (no worker here will ever run it,
  // and the kind-filtered fetch would otherwise strand it). The
  // timeout is evaluated with the job's decoded args, as River
  // does; undecodable args retry or discard by attempt count.
  // Pages of 1000 by ascending id (afterID) bound each scan.
  private async maybeRescue(ctx: AbortSignal): Promise<void> {
    const nowMs = Number(this.clock.nowMonotonicNs() / 1_000_000n);
    if (this.lastRescueMs !== null && nowMs - this.lastRescueMs < rescueIntervalMs) {
      return;
    }
    this.lastRescueMs = nowMs;
    const nowNs = this.clock.nowWallNs();
    let afterId = 0n;
    for (let page = 0; page < 100; page++) {
      const stuck = await this.executor.query(
        `SELECT ${jobColumns} FROM river_job
         WHERE state = 'running' AND attempted_at IS NOT NULL
           AND attempted_at < $1::timestamptz
           AND id > $2::bigint
         ORDER BY id LIMIT 1000`,
        [encodeTimestamptz(nowNs - rescueAfterDefaultNs), afterId.toString()],
        ctx,
      );
      if (stuck.rows.length === 0) break;
      for (const rawRow of stuck.rows) {
        const row = decodeJobRow(rawRow);
        afterId = row.id;
        await this.rescueRow(ctx, row, nowNs);
      }
      if (stuck.rows.length < 1000) break;
    }
  }

  private async rescueRow(
    ctx: AbortSignal,
    row: JobRow,
    nowNs: bigint,
  ): Promise<void> {
    if (row.attemptedAt === null) return;
    const metadata = { cancelAttemptedAt: zeroTime };
    try {
      jsonDecode(row.metadata, (d) => d.readStruct(metadata, "metadataWithCancelAttemptedAt", "struct", [{
        name: "cancel_attempted_at",
        decode: (field, target) => { target.cancelAttemptedAt = field.readTime(target.cancelAttemptedAt); },
      }]));
    } catch (err) {
      // Skip a corrupt row so it cannot prevent the poller rescuing
      // other jobs. River abandons its maintenance batch on this error.
      this.log("[jobs] job %d: error unmarshaling job metadata: %v", row.id, err);
      return;
    }
    const cancelAttempted = metadata.cancelAttemptedAt !== zeroTime;
    const definition = this.workersInternal.get(row.kind);
    let discardNow = false;
    if (definition === undefined) {
      discardNow = true;
    } else if (!cancelAttempted) {
      let timeoutNs: bigint;
      try {
        const args = definition.decodeArgs(row.encodedArgs);
        timeoutNs =
          definition.timeout?.(new Job(row, args)) ?? jobTimeoutDefaultNs;
      } catch (err) {
        // Args that no longer decode will never run: retry while
        // attempts remain, discard at the cap, recording why.
        this.log("[jobs] job %d: error unmarshaling job args: %v", row.id, err);
        await this.applyRescue(
          ctx,
          row,
          nowNs,
          row.attempt >= row.maxAttempts
            ? jobStateDiscarded
            : jobStateRetryable,
        );
        return;
      }
      if (timeoutNs < 0n) return; // never rescued, by declaration
      const effective = timeoutNs === 0n ? jobTimeoutDefaultNs : timeoutNs;
      if (nowNs - row.attemptedAt < effective) return;
    }
    const discarded =
      !cancelAttempted && (discardNow || row.attempt >= row.maxAttempts);
    await this.applyRescue(
      ctx,
      row,
      nowNs,
      cancelAttempted
        ? jobStateCancelled
        : discarded
          ? jobStateDiscarded
          : jobStateRetryable,
    );
  }

  private async applyRescue(
    ctx: AbortSignal,
    row: JobRow,
    nowNs: bigint,
    state: JobState,
  ): Promise<void> {
    const finalized = state !== jobStateRetryable;
    const errorCount = (row.errors?.length ?? 0) + 1;
    const rescueError = new AttemptError({
      at: nowNs,
      attempt: Math.max(0, row.attempt),
      error: "Stuck job rescued by JobRescuer",
      trace: "",
    });
    // Fenced on attempt + attempted_at: a row another poller already
    // rescued (or that finished and was retried) is not
    // double-transitioned.
    await this.executor.query(
      `UPDATE river_job SET
         state = $3::river_job_state,
         scheduled_at = $4::timestamptz,
         finalized_at = $5::timestamptz,
         errors = array_append(errors, $6::jsonb),
         metadata = metadata || jsonb_build_object(
           'river:rescue_count',
           coalesce(
             CASE WHEN jsonb_typeof(metadata -> 'river:rescue_count') = 'number'
                  THEN (metadata ->> 'river:rescue_count')::int END, 0) + 1)
       WHERE id = $1::bigint AND state = 'running'
         AND attempt = $7::smallint
         AND attempted_at = $2::timestamptz`,
      [
        row.id.toString(),
        encodeTimestamptz(row.attemptedAt as bigint),
        state,
        encodeTimestamptz(
          finalized
            ? row.scheduledAt
            : nextRetryNs(nowNs, errorCount, this.randomFloat),
        ),
        finalized ? encodeTimestamptz(nowNs) : null,
        attemptErrorJson(rescueError),
        row.attempt,
      ],
      ctx,
    );
  }

  private async checkRunningCancels(ctx: AbortSignal): Promise<void> {
    if (this.running.size === 0) return;
    const ids = [...this.running.keys()].map((id) => id.toString());
    const result = await this.executor.query(
      `SELECT id FROM river_job
       WHERE id = ANY($1::bigint[]) AND metadata ? 'cancel_attempted_at'`,
      [ids],
      ctx,
    );
    for (const row of result.rows) {
      const id = decodeInt64(row[0]);
      const running = this.running.get(id);
      if (running === undefined) continue;
      // D-10 polls for the stamp. Like River's conditional state SQL,
      // presence is sufficient here, independent of cancelRequested's decoding.
      running.controller.abort(errJobCancelledRemotely);
    }
  }

  private async fetchAvailable(
    ctx: AbortSignal,
    queue: string,
    maxToLock: number,
  ): Promise<JobRow[]> {
    const kinds = this.workersInternal.kinds();
    if (kinds.length === 0) return [];
    const nowNs = this.clock.nowWallNs();
    // Kind-filtered fetch: a job whose kind this deployment does not
    // register is left available for a deployment that does, instead
    // of being claimed and burning an attempt on an unknown-kind
    // failure. A paused queue (river_queue.paused_at) fetches
    // nothing, as River's producer honors.
    const result = await this.executor.query(
      `WITH locked_jobs AS (
         SELECT id FROM river_job
         WHERE state = 'available' AND queue = $1
           AND scheduled_at <= $2::timestamptz
           AND kind = ANY($6::text[])
           AND NOT EXISTS (
             SELECT 1 FROM river_queue
             WHERE river_queue.name = $1
               AND river_queue.paused_at IS NOT NULL)
         ORDER BY priority ASC, scheduled_at ASC, id ASC
         LIMIT $3::integer
         FOR UPDATE SKIP LOCKED
       )
       UPDATE river_job SET
         state = 'running',
         attempt = river_job.attempt + 1,
         attempted_at = $2::timestamptz,
         attempted_by = array_append(
           CASE WHEN array_length(river_job.attempted_by, 1) >= $4::int
                THEN river_job.attempted_by[
                  array_length(river_job.attempted_by, 1) + 2 - $4::int:]
                ELSE river_job.attempted_by END,
           $5::text)
       FROM locked_jobs
       WHERE river_job.id = locked_jobs.id
       RETURNING ${jobColumns
         .split(", ")
         .map((column) => `river_job.${column}`)
         .join(", ")}`,
      [
        queue,
        encodeTimestamptz(nowNs),
        maxToLock,
        maxAttemptedBy,
        this.clientId,
        kinds,
      ],
      ctx,
    );
    return result.rows.map(decodeJobRow);
  }

  private startJob(row: JobRow): RunningJob {
    const controller = new AbortController();
    const entry: RunningJob = {
      queue: row.queue,
      controller,
      // Assigned below, before the entry is visible to the poller.
      done: Promise.resolve(),
    };
    entry.done = this.runJob(row, entry).catch((err: unknown) => {
      // This queue writes final states directly. If the write fails, the
      // fenced rescuer recovers the row instead of River's completer retries.
      this.log("[jobs] job %d finalize failed: %v", row.id, err);
    });
    this.running.set(row.id, entry);
    const forget = () => {
      if (this.running.get(row.id) === entry) this.running.delete(row.id);
    };
    void entry.done.then(forget, forget);
    return entry;
  }

  private async runJob(row: JobRow, entry: RunningJob): Promise<void> {
    const attemptStartNs = this.clock.nowWallNs();
    const definition = this.workersInternal.get(row.kind);
    const metadataUpdates = new Map<string, string>();
    let workError: unknown = null;
    let hasError = false;
    if (definition === undefined) {
      // Unreachable through the kind-filtered fetch; kept for a
      // worker unregistered between fetch and start, with River's
      // UnknownJobKindError wording.
      hasError = true;
      workError = new PortError(
        "job kind is not registered in the client's Workers bundle: " +
          row.kind,
      );
    } else {
      let args: unknown;
      try {
        args = definition.decodeArgs(row.encodedArgs);
      } catch (err) {
        hasError = true;
        workError = err;
      }
      if (!hasError) {
        const job = new Job(row, args);
        let timeoutNs: bigint | undefined;
        try {
          timeoutNs = definition.timeout?.(job);
        } catch (err) {
          hasError = true;
          workError = err;
        }
        if (!hasError) {
          // River timeout semantics: zero/absent is the client
          // default (one minute); negative is no timeout.
          const effective =
            timeoutNs === undefined || timeoutNs === 0n
              ? jobTimeoutDefaultNs
              : timeoutNs;
          const timeoutSignal =
            effective > 0n
              ? AbortSignal.timeout(Number(effective / 1_000_000n))
              : null;
          // Stop cancels only fetches. Start's caller and the job
          // deadline can still cancel a worker, as can a remote request.
          const signals = [entry.controller.signal];
          if (this.workParent !== null) signals.push(this.workParent);
          if (timeoutSignal !== null) signals.push(timeoutSignal);
          const workSignal = AbortSignal.any(signals);
          workContexts.set(workSignal, {
            client: this,
            jobId: row.id,
            attempt: row.attempt,
            attemptedAt: row.attemptedAt,
            metadataUpdates,
          });
          try {
            await definition.work(workSignal, job);
          } catch (err) {
            hasError = true;
            workError =
              workSignal.reason === errJobCancelledRemotely
                ? errJobCancelledRemotely
                : workSignal.aborted && err === workSignal.reason
                  ? contextError(workSignal)
                  : err;
          } finally {
            workContexts.delete(workSignal);
          }
        }
      }
    }
    await this.finalize(row, attemptStartNs, hasError, workError, metadataUpdates);
  }

  private async finalize(
    row: JobRow,
    attemptStartNs: bigint,
    hasError: boolean,
    workError: unknown,
    metadataUpdates: Map<string, string>,
  ): Promise<void> {
    const nowNs = this.clock.nowWallNs();
    let state: JobState;
    let scheduledAtNs = row.scheduledAt;
    let finalizedAtNs: bigint | null = null;
    let attempt = row.attempt;
    let errorJson: string | null = null;
    const recordError = (error: string, trace: string) =>
      attemptErrorJson(
        new AttemptError({
          at: attemptStartNs,
          attempt: row.attempt,
          error,
          trace,
        }),
      );
    // JS has no panic/error distinction: a PortError is an expected
    // failure (trace "" as in Go), any other throw is the panic
    // analogue and keeps its stack as the trace.
    const traceOf = (err: unknown): string =>
      err instanceof Error && !(err instanceof PortError)
        ? (err.stack ?? "")
        : "";
    if (!hasError) {
      state = jobStateCompleted;
      finalizedAtNs = nowNs;
    } else {
      const cancelError = errorsAs(workError, JobCancelError);
      const snoozeError = errorsAs(workError, JobSnoozeError);
      if (cancelError !== null) {
        state = jobStateCancelled;
        finalizedAtNs = nowNs;
        errorJson = recordError(
          workError instanceof Error ? workError.message : String(workError),
          "",
        );
      } else if (snoozeError !== null) {
        attempt = Math.max(0, row.attempt - 1);
        scheduledAtNs = nowNs + snoozeError.duration;
        state =
          scheduledAtNs - nowNs <= schedulerIntervalNs
            ? jobStateAvailable
            : jobStateScheduled;
        const snoozes = readSnoozes(row.metadata);
        metadataUpdates.set("snoozes", String(snoozes + 1));
      } else if (row.attempt >= row.maxAttempts) {
        state = jobStateDiscarded;
        finalizedAtNs = nowNs;
        errorJson = recordError(
          workError instanceof Error ? workError.message : String(workError),
          traceOf(workError),
        );
      } else {
        scheduledAtNs = nextRetryNs(
          nowNs,
          (row.errors?.length ?? 0) + 1,
          this.randomFloat,
        );
        state =
          scheduledAtNs - nowNs <= schedulerIntervalNs
            ? jobStateAvailable
            : jobStateRetryable;
        errorJson = recordError(
          workError instanceof Error ? workError.message : String(workError),
          traceOf(workError),
        );
      }
    }
    const metadataMerge =
      metadataUpdates.size > 0
        ? "{" +
          [...metadataUpdates.entries()]
            .map(([key, value]) => `${jsonQuote(key)}:${value}`)
            .join(",") +
          "}"
        : null;
    // JobSetStateIfRunning semantics, fenced on attempt +
    // attempted_at: the state transition applies only while this
    // attempt still owns the row, so a zombie finalize (the attempt
    // was rescued and retried) changes nothing — not even metadata.
    // While the fence holds but the row already left running (the
    // rescuer transitioned this same attempt), the metadata merge
    // still lands, as River's does. A cancel requested while the
    // job ran turns a would-retry outcome into cancelled; completed
    // and discarded stand.
    await this.executor.query(
      `UPDATE river_job SET
         attempt = CASE
           WHEN state <> 'running' THEN attempt
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN attempt ELSE $3::smallint END,
         errors = CASE
           WHEN state = 'running' AND $4::jsonb IS NOT NULL
           THEN array_append(errors, $4::jsonb) ELSE errors END,
         finalized_at = CASE
           WHEN state <> 'running' THEN finalized_at
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN $7::timestamptz ELSE $5::timestamptz END,
         metadata = CASE WHEN $8::jsonb IS NULL THEN metadata
                         ELSE metadata || $8::jsonb END,
         scheduled_at = CASE
           WHEN state <> 'running' THEN scheduled_at
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN scheduled_at ELSE $6::timestamptz END,
         state = CASE
           WHEN state <> 'running' THEN state
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN 'cancelled'::river_job_state ELSE $2::river_job_state END
       WHERE id = $1::bigint
         AND attempt = $9::smallint
         AND attempted_at IS NOT DISTINCT FROM $10::timestamptz`,
      [
        row.id.toString(),
        state,
        attempt,
        errorJson,
        encodeTimestamptz(finalizedAtNs),
        encodeTimestamptz(scheduledAtNs),
        encodeTimestamptz(nowNs),
        metadataMerge,
        row.attempt,
        row.attemptedAt === null
          ? null
          : encodeTimestamptz(row.attemptedAt),
      ],
      // Finalize must land even when the caller's context cancelled:
      // the row transition is the record of the attempt.
      new AbortController().signal,
    );
  }
}

function readSnoozes(metadata: Uint8Array): number {
  try {
    const parsed = jsonUnmarshal(metadata);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)["snoozes"];
      if (typeof value === "number") return value;
    }
  } catch {
    return 0;
  }
  return 0;
}

// newClient mirrors jobs.NewClient: the engine must carry a pool.
export function newClient(engine: Engine, deps?: ClientDeps): Client {
  if (engine.db === null) {
    throw errorf(
      "the jobs client needs the pgx pool, got %T",
      engine.db,
    );
  }
  return new Client(engine.db, deps);
}

// Nil-receiver forms (PORTING.md section 1): Go guards c == nil in
// Stop/Enqueue/Get/LatestByArg/Cancel, so the port keeps the guard
// reachable as standalone functions taking Client | null. A client
// that exists but has not started answers exactly as Go's nil
// riverClient does.
export async function jobsStop(client: Client | null): Promise<void> {
  if (client === null) return;
  await client.stop();
}

export async function jobsEnqueue(
  client: Client | null,
  ctx: AbortSignal,
  args: JobArgs,
): Promise<string> {
  if (client === null) throw errNotSupportedInStatelessMode;
  return client.enqueue(ctx, args);
}

export async function jobsGet(
  client: Client | null,
  ctx: AbortSignal,
  jobId: string,
): Promise<JobRow | null> {
  if (client === null) return null;
  return client.get(ctx, jobId);
}

export async function jobsLatestByArg(
  client: Client | null,
  ctx: AbortSignal,
  kind: string,
  argKey: string,
  argValue: string,
): Promise<JobRow | null> {
  if (client === null) return null;
  return client.latestByArg(ctx, kind, argKey, argValue);
}

export async function jobsCancel(
  client: Client | null,
  ctx: AbortSignal,
  jobId: string,
): Promise<boolean> {
  if (client === null) return false;
  return client.cancel(ctx, jobId);
}

// --- River schema migration (rivermigrate bundle, river v0.45.0) ----

const riverMigrations: string[] = [
  // 001_create_river_migration
  `CREATE TABLE river_migration(
     id bigserial PRIMARY KEY,
     created_at timestamptz NOT NULL DEFAULT NOW(),
     version bigint NOT NULL,
     CONSTRAINT version CHECK (version >= 1)
   );
   CREATE UNIQUE INDEX ON river_migration USING btree(version);`,
  // 002_initial_schema
  `CREATE TYPE river_job_state AS ENUM(
     'available', 'cancelled', 'completed', 'discarded',
     'retryable', 'running', 'scheduled'
   );
   CREATE TABLE river_job(
     id bigserial PRIMARY KEY,
     state river_job_state NOT NULL DEFAULT 'available',
     attempt smallint NOT NULL DEFAULT 0,
     max_attempts smallint NOT NULL,
     attempted_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT NOW(),
     finalized_at timestamptz,
     scheduled_at timestamptz NOT NULL DEFAULT NOW(),
     priority smallint NOT NULL DEFAULT 1,
     args jsonb,
     attempted_by text[],
     errors jsonb[],
     kind text NOT NULL,
     metadata jsonb NOT NULL DEFAULT '{}',
     queue text NOT NULL DEFAULT 'default',
     tags varchar(255)[],
     CONSTRAINT finalized_or_finalized_at_null CHECK ((state IN ('cancelled', 'completed', 'discarded') AND finalized_at IS NOT NULL) OR finalized_at IS NULL),
     CONSTRAINT max_attempts_is_positive CHECK (max_attempts > 0),
     CONSTRAINT priority_in_range CHECK (priority >= 1 AND priority <= 4),
     CONSTRAINT queue_length CHECK (char_length(queue) > 0 AND char_length(queue) < 128),
     CONSTRAINT kind_length CHECK (char_length(kind) > 0 AND char_length(kind) < 128)
   );
   CREATE INDEX river_job_kind ON river_job USING btree(kind);
   CREATE INDEX river_job_state_and_finalized_at_index ON river_job USING btree(state, finalized_at) WHERE finalized_at IS NOT NULL;
   CREATE INDEX river_job_prioritized_fetching_index ON river_job USING btree(state, queue, priority, scheduled_at, id);
   CREATE INDEX river_job_args_index ON river_job USING GIN(args);
   CREATE INDEX river_job_metadata_index ON river_job USING GIN(metadata);
   CREATE OR REPLACE FUNCTION river_job_notify()
     RETURNS TRIGGER AS $$
   DECLARE payload json;
   BEGIN
     IF NEW.state = 'available' THEN
       payload = json_build_object('queue', NEW.queue);
       PERFORM pg_notify('river_insert', payload::text);
     END IF;
     RETURN NULL;
   END;
   $$ LANGUAGE plpgsql;
   CREATE TRIGGER river_notify AFTER INSERT ON river_job
     FOR EACH ROW EXECUTE PROCEDURE river_job_notify();
   CREATE UNLOGGED TABLE river_leader(
     elected_at timestamptz NOT NULL,
     expires_at timestamptz NOT NULL,
     leader_id text NOT NULL,
     name text PRIMARY KEY,
     CONSTRAINT name_length CHECK (char_length(name) > 0 AND char_length(name) < 128),
     CONSTRAINT leader_id_length CHECK (char_length(leader_id) > 0 AND char_length(leader_id) < 128)
   );`,
  // 003_river_job_tags_non_null
  `ALTER TABLE river_job ALTER COLUMN tags SET DEFAULT '{}';
   UPDATE river_job SET tags = '{}' WHERE tags IS NULL;
   ALTER TABLE river_job ALTER COLUMN tags SET NOT NULL;`,
  // 004_pending_and_more
  `ALTER TABLE river_job ALTER COLUMN args SET DEFAULT '{}';
   UPDATE river_job SET args = '{}' WHERE args IS NULL;
   ALTER TABLE river_job ALTER COLUMN args SET NOT NULL;
   ALTER TABLE river_job ALTER COLUMN args DROP DEFAULT;
   ALTER TABLE river_job ALTER COLUMN metadata SET DEFAULT '{}';
   UPDATE river_job SET metadata = '{}' WHERE metadata IS NULL;
   ALTER TABLE river_job ALTER COLUMN metadata SET NOT NULL;
   ALTER TYPE river_job_state ADD VALUE IF NOT EXISTS 'pending' AFTER 'discarded';
   ALTER TABLE river_job DROP CONSTRAINT finalized_or_finalized_at_null;
   ALTER TABLE river_job ADD CONSTRAINT finalized_or_finalized_at_null CHECK (
     (finalized_at IS NULL AND state NOT IN ('cancelled', 'completed', 'discarded')) OR
     (finalized_at IS NOT NULL AND state IN ('cancelled', 'completed', 'discarded'))
   );
   DROP TRIGGER river_notify ON river_job;
   DROP FUNCTION river_job_notify;
   CREATE TABLE river_queue (
     name text PRIMARY KEY NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
     paused_at timestamptz,
     updated_at timestamptz NOT NULL
   );
   ALTER TABLE river_leader
     ALTER COLUMN name SET DEFAULT 'default',
     DROP CONSTRAINT name_length,
     ADD CONSTRAINT name_length CHECK (name = 'default');`,
  // 005_migration_unique_client
  `DO $body$
   BEGIN
     IF (SELECT to_regclass('river_migration') IS NOT NULL) THEN
       ALTER TABLE river_migration RENAME TO river_migration_old;
       CREATE TABLE river_migration(
         line TEXT NOT NULL,
         version bigint NOT NULL,
         created_at timestamptz NOT NULL DEFAULT NOW(),
         CONSTRAINT line_length CHECK (char_length(line) > 0 AND char_length(line) < 128),
         CONSTRAINT version_gte_1 CHECK (version >= 1),
         PRIMARY KEY (line, version)
       );
       INSERT INTO river_migration (created_at, line, version)
       SELECT created_at, 'main', version FROM river_migration_old;
       DROP TABLE river_migration_old;
     END IF;
   END;
   $body$ LANGUAGE 'plpgsql';
   ALTER TABLE river_job ADD COLUMN IF NOT EXISTS unique_key bytea;
   CREATE UNIQUE INDEX IF NOT EXISTS river_job_kind_unique_key_idx
     ON river_job (kind, unique_key) WHERE unique_key IS NOT NULL;
   CREATE UNLOGGED TABLE river_client (
     id text PRIMARY KEY NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     metadata jsonb NOT NULL DEFAULT '{}',
     paused_at timestamptz,
     updated_at timestamptz NOT NULL,
     CONSTRAINT name_length CHECK (char_length(id) > 0 AND char_length(id) < 128)
   );
   CREATE UNLOGGED TABLE river_client_queue (
     river_client_id text NOT NULL REFERENCES river_client (id) ON DELETE CASCADE,
     name text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     max_workers bigint NOT NULL DEFAULT 0,
     metadata jsonb NOT NULL DEFAULT '{}',
     num_jobs_completed bigint NOT NULL DEFAULT 0,
     num_jobs_running bigint NOT NULL DEFAULT 0,
     updated_at timestamptz NOT NULL,
     PRIMARY KEY (river_client_id, name),
     CONSTRAINT name_length CHECK (char_length(name) > 0 AND char_length(name) < 128),
     CONSTRAINT num_jobs_completed_zero_or_positive CHECK (num_jobs_completed >= 0),
     CONSTRAINT num_jobs_running_zero_or_positive CHECK (num_jobs_running >= 0)
   );`,
  // 006_bulk_unique
  `CREATE OR REPLACE FUNCTION river_job_state_in_bitmask(bitmask BIT(8), state river_job_state)
   RETURNS boolean LANGUAGE SQL IMMUTABLE AS $$
     SELECT CASE state
       WHEN 'available' THEN get_bit(bitmask, 7)
       WHEN 'cancelled' THEN get_bit(bitmask, 6)
       WHEN 'completed' THEN get_bit(bitmask, 5)
       WHEN 'discarded' THEN get_bit(bitmask, 4)
       WHEN 'pending'   THEN get_bit(bitmask, 3)
       WHEN 'retryable' THEN get_bit(bitmask, 2)
       WHEN 'running'   THEN get_bit(bitmask, 1)
       WHEN 'scheduled' THEN get_bit(bitmask, 0)
       ELSE 0
     END = 1;
   $$;
   ALTER TABLE river_job ADD COLUMN IF NOT EXISTS unique_states BIT(8);
   CREATE UNIQUE INDEX IF NOT EXISTS river_job_unique_idx ON river_job (unique_key)
     WHERE unique_key IS NOT NULL
       AND unique_states IS NOT NULL
       AND river_job_state_in_bitmask(unique_states, state);
   DROP INDEX river_job_kind_unique_key_idx;`,
  // 007_notification_outbox_sqlite_jsonb_and_sql_cleanup
  `CREATE TABLE river_notification (
     id bigserial PRIMARY KEY,
     created_at timestamptz NOT NULL DEFAULT now(),
     payload text NOT NULL,
     topic text NOT NULL,
     CONSTRAINT topic_length CHECK (length(topic) > 0 AND length(topic) < 128)
   );
   CREATE INDEX river_notification_created_at_idx ON river_notification (created_at);
   CREATE INDEX river_notification_topic_id_idx ON river_notification (topic, id);
   DROP TABLE river_client_queue;
   DROP TABLE river_client;
   ALTER TABLE river_job ALTER COLUMN max_attempts SET DEFAULT 25;
   ALTER TABLE river_queue ALTER COLUMN updated_at SET DEFAULT CURRENT_TIMESTAMP;`,
];

// migrateRiverSchema applies the unapplied rivermigrate versions in
// order under the river-migration advisory lock during the release. Each version
// runs in its own transaction (004's ALTER TYPE ... ADD VALUE cannot
// share one with later use of the new value).
export async function migrateRiverSchema(
  ctx: AbortSignal,
  executor: Executor,
): Promise<void> {
  const release = await acquireAdvisoryLock(
    ctx,
    executor,
    riverMigrationLockId,
    "river migration",
  );
  try {
    await applyRiverMigrations(ctx, executor);
  } catch (err) {
    await release().catch(() => undefined);
    throw errorf("failed to migrate the river schema: %w", err);
  }
  await release();
}

async function applyRiverMigrations(ctx: AbortSignal, executor: Executor): Promise<void> {
  const existing = new Set<number>();
  const tableCheck = await executor.query(
    "SELECT to_regclass('river_migration') IS NOT NULL",
    [],
    ctx,
  );
  if (tableCheck.rows[0]?.[0] === true) {
    const columnCheck = await executor.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_name = 'river_migration' AND column_name = 'line'
       )`,
      [],
      ctx,
    );
    const hasLine = columnCheck.rows[0]?.[0] === true;
    const versions = await executor.query(
      hasLine
        ? "SELECT version FROM river_migration WHERE line = 'main'"
        : "SELECT version FROM river_migration",
      [],
      ctx,
    );
    for (const row of versions.rows) {
      existing.add(Number(decodeInt64(row[0])));
    }
  }
  for (let index = 0; index < riverMigrations.length; index++) {
    const version = index + 1;
    if (existing.has(version)) continue;
    await executor.transaction(
      async (tx) => {
        await tx.query(riverMigrations[index], [], ctx);
        if (version >= 5) {
          await tx.query(
            "INSERT INTO river_migration (line, version) VALUES ('main', $1::bigint)",
            [String(version)],
            ctx,
          );
        } else {
          await tx.query(
            "INSERT INTO river_migration (version) VALUES ($1::bigint)",
            [String(version)],
            ctx,
          );
        }
      },
      { signal: ctx },
    );
  }
}
