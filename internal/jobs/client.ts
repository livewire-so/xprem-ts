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
// precondition recorded in stage4-freeze.md section 9.
//
// The River schema DDL embedded below is the rivermigrate bundle of
// river v0.45.0 (the go.mod pin), applied under the river-migration
// advisory lock exactly where Go applies it. Schema creation stays a
// release/startup step, never an edge request-time step.

import { configLogger } from "../../config/config.ts";
import type { Engine } from "../database/database.ts";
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
  jsonEncodeAny,
  jsonField,
  jsonQuote,
  jsonUnmarshal,
} from "../gostd/encoding_json.ts";
import { errorf, sprintf } from "../gostd/fmt.ts";
import { formatRFC3339Nano, zeroTime, parseRFC3339Nano } from "../gostd/time.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { errNotSupportedInStatelessMode } from "../repository/errors.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { errorsAs, PortError } from "../types/errors.ts";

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
// in Go. timeout returns a time.Duration in nanoseconds; absent or
// zero means River's JobTimeoutDefault (one minute). A worker with no
// timeout is never rescued by River, which is why every ported worker
// declares one (D-10); the default here is the client timeout Go
// applies when a worker declares none.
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
export type PeriodicSchedule = (currentNs: bigint) => bigint | null;

export function periodicInterval(intervalNs: bigint): PeriodicSchedule {
  return (currentNs) => currentNs + intervalNs;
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
  // intervalNs, when set, is the fixed interval the schedule ticks
  // on; the period bucket is floor(now / interval) * interval (D-10).
  // Without it the bucket is the scheduled instant itself.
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
    super(
      cause instanceof Error ? cause.message : "job cancelled",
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
    super(sprintf("job snoozed for %s", duration.toString()), {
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
const maxAttemptedBy = 10;
const maxOutputSizeBytes = 32 * 1024 * 1024;

// Poll bounds (D-10): at most 1s plus jitter, floor 100ms.
const pollIntervalDefaultMs = 500;
const pollIntervalMinMs = 100;
const pollIntervalMaxMs = 1000;
const rescueIntervalMs = 30_000;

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
}

interface PeriodicState {
  job: PeriodicJob;
  nextRunNs: bigint | null;
  started: boolean;
}

interface RunningJob {
  id: bigint;
  queue: string;
  controller: AbortController;
  done: Promise<void>;
}

// The work-context registry: river.ClientFromContextSafely and
// river.RecordOutput read the client and the metadata-update sink out
// of the worker's context. The TS context is the AbortSignal handed
// to Work, so the association rides a WeakMap keyed by that signal —
// explicit threading, no ambient state (PORTING.md section 7).
interface WorkContext {
  client: Client;
  jobId: bigint;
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
    const bytes = decodeBytes(entry);
    const parsed =
      bytes === null ? null : (jsonUnmarshal(bytes) as unknown);
    const record =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const at = jsonField(record, "at");
    let atNs = zeroTime;
    if (typeof at === "string") {
      try {
        atNs = parseRFC3339Nano(at);
      } catch {
        atNs = zeroTime;
      }
    }
    const attempt = jsonField(record, "attempt");
    const error = jsonField(record, "error");
    const trace = jsonField(record, "trace");
    return new AttemptError({
      at: atNs,
      attempt: typeof attempt === "number" ? attempt : 0,
      error: typeof error === "string" ? error : "",
      trace: typeof trace === "string" ? trace : "",
    });
  });
}

function uniqueStatesFromBitmask(value: unknown): JobState[] | null {
  if (value === null || value === undefined) return null;
  // bit(8) arrives as its text form ("10101010") through the executor.
  const text = typeof value === "string" ? value : String(value);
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
  const states: JobState[] = [];
  for (let i = 0; i < 8 && i < text.length; i++) {
    if (text[i] === "1") states.push(order[i]);
  }
  return states;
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
    return value.map((entry) => (typeof entry === "string" ? entry : ""));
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
    metadata: decodeBytes(row[13]) ?? utf8Bytes("{}"),
    queue: String(row[14]),
    tags: textArray(row[15]),
    uniqueKey: decodeBytes(row[16]),
    uniqueStates: uniqueStatesFromBitmask(row[17]),
  });
}

// buildUniqueKeyString mirrors river's dbunique: &kind=, &args= (the
// unique-tagged subset or the whole args, keys sorted), &period=
// (scheduled instant truncated to the period, RFC3339), &queue=; the
// stored key is the SHA-256 of that string. Byte-identical keys are
// what let a Go insert and a TS insert collide on the same index.
export function buildUniqueKeyString(
  uniqueOpts: UniqueOpts,
  kind: string,
  encodedArgs: string,
  uniqueArgKeys: string[],
  queue: string,
  scheduledAtNs: bigint,
): string {
  let out = "";
  if (!uniqueOpts.excludeKind) {
    out += "&kind=" + kind;
  }
  if (uniqueOpts.byArgs) {
    const parsed = jsonUnmarshal(utf8Bytes(encodedArgs));
    const record =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const keys =
      uniqueArgKeys.length > 0
        ? [...uniqueArgKeys].sort()
        : Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      parts.push(`${jsonQuote(key)}:${jsonEncodeAny(record[key])}`);
    }
    out += "&args={" + parts.join(",") + "}";
  }
  if (uniqueOpts.byPeriod !== undefined && uniqueOpts.byPeriod !== 0n) {
    const period = uniqueOpts.byPeriod;
    const lower = scheduledAtNs - (((scheduledAtNs % period) + period) % period);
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
  return (
    opts === undefined ||
    (!opts.byArgs &&
      (opts.byPeriod === undefined || opts.byPeriod === 0n) &&
      !opts.byQueue &&
      (opts.byState === undefined || opts.byState === null) &&
      !opts.excludeKind)
  );
}

// nextRetryNs is River's default retry policy: errorCount^4 seconds
// with +/-10% jitter, capped at the maximum duration. errorCount is
// the number of recorded errors plus this failure.
export function nextRetryNs(
  nowNs: bigint,
  errorCount: number,
  randomFloat: () => number,
): bigint {
  const maxDurationSeconds = Number(2n ** 63n - 1n) / 1e9;
  let retrySeconds = Math.min(errorCount ** 4, maxDurationSeconds);
  if (retrySeconds !== maxDurationSeconds) {
    retrySeconds += retrySeconds * (randomFloat() * 0.2 - 0.1);
    retrySeconds = Math.min(retrySeconds, maxDurationSeconds);
  }
  return nowNs + BigInt(Math.round(retrySeconds * 1e9));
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
  private started = false;
  private stopController: AbortController | null = null;
  private loopDone: Promise<void> | null = null;
  private lastRescueMs: number | null = null;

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
    this.clientId = deps?.clientId ?? "ts-jobs";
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
          const timer = setTimeout(resolve, ms);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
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
    this.periodic.push({ job, nextRunNs: null, started: false });
  }

  async start(ctx: AbortSignal): Promise<void> {
    let release: () => Promise<void>;
    try {
      release = await acquireAdvisoryLock(
        ctx,
        this.executor,
        riverMigrationLockId,
        "river migration",
      );
    } catch (err) {
      throw err;
    }
    try {
      await migrateRiverSchema(ctx, this.executor);
    } catch (err) {
      await release().catch(() => undefined);
      throw errorf("failed to migrate the river schema: %w", err);
    }
    await release();
    if (this.started) {
      throw errorf("failed to start the river client: %w", new PortError("client already started"));
    }
    this.started = true;
    this.stopController = new AbortController();
    const loopSignal = AbortSignal.any([ctx, this.stopController.signal]);
    this.loopDone = this.pollLoop(loopSignal);
    // The loop is supervised: its failures log, never float.
    this.loopDone.catch((err: unknown) => {
      this.log("[jobs] poll loop stopped: %v", err);
    });
    this.log("🛠️  [JOBS] River job client started");
  }

  // stop halts polling and waits for in-flight jobs, up to Go's 30s
  // graceful-stop deadline. Jobs still running past it stay running
  // in the table and are rescued by another poller.
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.stopController?.abort();
    const deadlineMs = 30_000;
    const inFlight = [...this.running.values()].map((job) => job.done);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), deadlineMs);
    });
    const outcome = await Promise.race([
      Promise.allSettled(inFlight).then(() => "done" as const),
      timedOut,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === "timeout") {
      this.log(
        "[jobs] river client did not stop cleanly: %v",
        new PortError("context deadline exceeded"),
      );
    }
    await this.loopDone?.catch(() => undefined);
  }

  // enqueue inserts args as a job; errAlreadyRunning when a unique
  // constraint skipped the insert.
  async enqueue(ctx: AbortSignal, args: JobArgs): Promise<string> {
    if (!this.started) {
      throw errNotSupportedInStatelessMode;
    }
    const inserted = await this.insert(ctx, args, undefined);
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
  ): Promise<{ job: JobRow; uniqueSkippedAsDuplicate: boolean }> {
    const jobInsertOpts = args.insertOpts?.() ?? {};
    const opts = insertOpts ?? {};
    const nowNs = this.clock.nowWallNs();
    const maxAttempts =
      opts.maxAttempts || jobInsertOpts.maxAttempts || maxAttemptsDefault;
    const priority =
      opts.priority || jobInsertOpts.priority || priorityDefault;
    if (priority < 1 || priority > 4) {
      throw errorf(
        "failed to enqueue the job: %w",
        new PortError("priority must be between 1 and 4"),
      );
    }
    const queue = opts.queue || jobInsertOpts.queue || queueDefault;
    const tags = opts.tags ?? jobInsertOpts.tags ?? [];
    let uniqueOpts = opts.uniqueOpts;
    if (uniqueOptsIsEmpty(uniqueOpts)) uniqueOpts = jobInsertOpts.uniqueOpts;
    const scheduledAtNs =
      opts.scheduledAt ?? jobInsertOpts.scheduledAt ?? null;
    let state: JobState =
      scheduledAtNs !== null ? jobStateScheduled : jobStateAvailable;
    if (opts.pending) state = jobStatePending;
    const encodedArgs = args.encodeArgs();
    let uniqueKey: Uint8Array | null = null;
    let uniqueStatesMask = 0;
    if (!uniqueOptsIsEmpty(uniqueOpts)) {
      const resolved = uniqueOpts as UniqueOpts;
      uniqueKey = uniqueKeyFor(
        resolved,
        args.kind(),
        encodedArgs,
        args.uniqueArgKeys?.() ?? [],
        queue,
        scheduledAtNs ?? nowNs,
      );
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
    let result;
    try {
      result = await this.executor.query(
        `INSERT INTO river_job (
           args, created_at, kind, max_attempts, metadata, priority,
           queue, scheduled_at, state, tags, unique_key, unique_states
         ) VALUES (
           $1::jsonb, $2::timestamptz, $3, $4::smallint, $5::jsonb,
           $6::smallint, $7, $8::timestamptz, $9::river_job_state,
           $10::varchar(255)[], $11::bytea,
           nullif($12::integer, 0)::bit(8)
         )
         ON CONFLICT (unique_key)
           WHERE unique_key IS NOT NULL
             AND unique_states IS NOT NULL
             AND river_job_state_in_bitmask(unique_states, state)
           DO UPDATE SET kind = EXCLUDED.kind
         RETURNING ${jobColumns}, (xmax <> 0) AS unique_skipped_as_duplicate`,
        [
          encodedArgs,
          encodeTimestamptz(nowNs),
          args.kind(),
          maxAttempts,
          metadata,
          priority,
          queue,
          encodeTimestamptz(scheduledAtNs ?? nowNs),
          state,
          tags,
          byteaParam(uniqueKey),
          uniqueStatesMask,
        ],
        ctx,
      );
    } catch (err) {
      throw errorf("failed to enqueue the job: %w", err);
    }
    const row = result.rows[0];
    return {
      job: decodeJobRow(row),
      uniqueSkippedAsDuplicate: row[18] === true,
    };
  }

  async get(ctx: AbortSignal, jobId: string): Promise<JobRow | null> {
    if (!this.started) return null;
    let id: bigint;
    try {
      id = parseJobId(jobId);
    } catch {
      return null;
    }
    let result;
    try {
      result = await this.executor.query(
        `SELECT ${jobColumns} FROM river_job WHERE id = $1::bigint LIMIT 1`,
        [id.toString()],
        ctx,
      );
    } catch (err) {
      throw errorf("failed to read the job: %w", err);
    }
    if (result.rows.length === 0) return null;
    return decodeJobRow(result.rows[0]);
  }

  // latestByArg returns the newest job of the kind whose args carry the value
  // at the key, or nil.
  async latestByArg(
    ctx: AbortSignal,
    kind: string,
    argKey: string,
    argValue: string,
  ): Promise<JobRow | null> {
    if (!this.started) return null;
    let result;
    try {
      result = await this.executor.query(
        `SELECT ${jobColumns} FROM river_job
         WHERE kind = $1 AND args->>$2 = $3
         ORDER BY id DESC LIMIT 1`,
        [kind, argKey, argValue],
        ctx,
      );
    } catch (err) {
      throw errorf("failed to list the scope's jobs: %w", err);
    }
    if (result.rows.length === 0) return null;
    return decodeJobRow(result.rows[0]);
  }

  // cancel stops a job: immediately when it still waits, at its next context
  // check when it runs. False means the job is unknown.
  async cancel(ctx: AbortSignal, jobId: string): Promise<boolean> {
    if (!this.started) return false;
    let id: bigint;
    try {
      id = parseJobId(jobId);
    } catch {
      return false;
    }
    const nowNs = this.clock.nowWallNs();
    let result;
    try {
      // River's JobCancel without the pg_notify: poll-only fetch has
      // no listener, so a running job learns of the cancel from the
      // metadata stamp the poll loop checks (D-10).
      result = await this.executor.query(
        `UPDATE river_job SET
           state = CASE WHEN state = 'running' THEN state
                        ELSE 'cancelled'::river_job_state END,
           finalized_at = CASE WHEN state = 'running' THEN finalized_at
                               ELSE $2::timestamptz END,
           metadata = jsonb_set(metadata, '{cancel_attempted_at}'::text[],
                                $3::jsonb, true)
         WHERE id = $1::bigint
           AND state NOT IN ('cancelled', 'completed', 'discarded')
           AND finalized_at IS NULL
         RETURNING id`,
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
      throw errorf("failed to cancel the job: %w", err);
    }
    return true;
  }

  // jobUpdate merges the work context's recorded metadata updates
  // (recordOutput) into the row, River's JobUpdate with empty params
  // as the tracker calls it.
  async jobUpdate(
    ctx: AbortSignal,
    jobId: bigint,
    _params: Record<string, never>,
  ): Promise<JobRow> {
    const work = workContexts.get(ctx);
    const updates = work?.metadataUpdates;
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
       WHERE id = $1::bigint
       RETURNING ${jobColumns}`,
      [jobId.toString(), merge],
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
  async pollOnce(ctx: AbortSignal): Promise<void> {
    await this.scheduleDue(ctx);
    await this.tickPeriodic(ctx);
    await this.maybeRescue(ctx);
    await this.checkRunningCancels(ctx);
    for (const [queue, maxWorkers] of this.queueMaxWorkers) {
      const runningInQueue = [...this.running.values()].filter(
        (job) => job.queue === queue,
      ).length;
      const free = maxWorkers - runningInQueue;
      if (free <= 0) continue;
      const fetched = await this.fetchAvailable(ctx, queue, free);
      for (const row of fetched) {
        this.startJob(ctx, row);
      }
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
    for (const state of this.periodic) {
      if (!state.started) {
        state.started = true;
        state.nextRunNs = state.job.opts.runOnStart
          ? nowNs
          : state.job.schedule(nowNs);
        if (!state.job.opts.runOnStart) continue;
      }
      if (state.nextRunNs === null || nowNs < state.nextRunNs) continue;
      const scheduledNs = state.nextRunNs;
      state.nextRunNs = state.job.schedule(nowNs);
      const constructed = state.job.constructorFn();
      if (constructed === null) continue;
      // Single-fire: the insert carries a unique key over kind +
      // unique args + period bucket with live-state uniqueness, so
      // the unique index rejects every other scheduler's insert for
      // the period and the loser reads it as already-fired (D-10).
      const intervalNs = state.job.opts.intervalNs;
      const bucketNs =
        intervalNs !== undefined && intervalNs > 0n
          ? scheduledNs - (((scheduledNs % intervalNs) + intervalNs) % intervalNs)
          : scheduledNs;
      const baseOpts = constructed.args.insertOpts?.() ?? {};
      const uniqueOpts: UniqueOpts = {
        ...(baseOpts.uniqueOpts ?? {}),
        byArgs: true,
        // The period component of the key is the bucket instant:
        // truncating the pinned bucket by the interval (or by 1ns
        // for a cron-style scheduled instant) yields the bucket.
        byPeriod:
          intervalNs !== undefined && intervalNs > 0n ? intervalNs : 1n,
        byState: [
          jobStateAvailable,
          jobStatePending,
          jobStateRunning,
          jobStateRetryable,
          jobStateScheduled,
          jobStateCompleted,
          jobStateDiscarded,
          jobStateCancelled,
        ],
      };
      try {
        await this.insert(ctx, constructed.args, {
          ...constructed.insertOpts,
          scheduledAt: bucketNs,
          uniqueOpts,
        });
      } catch (err) {
        this.log("[jobs] periodic job insert failed: %v", err);
      }
    }
  }

  // maybeRescue recovers stuck running jobs: one atomic UPDATE moves
  // rows running past max(1h, worker timeout) to retryable with the
  // next-retry backoff, or discarded at max attempts, appending the
  // rescue error — River's rescuer transitions, claimable by any
  // poller, conditional on the row still running with the same
  // attempted_at so a rescued job is never double-transitioned.
  private async maybeRescue(ctx: AbortSignal): Promise<void> {
    const nowMs = Number(this.clock.nowMonotonicNs() / 1_000_000n);
    if (this.lastRescueMs !== null && nowMs - this.lastRescueMs < rescueIntervalMs) {
      return;
    }
    this.lastRescueMs = nowMs;
    const nowNs = this.clock.nowWallNs();
    // The rescue horizon is per kind (worker timeout); kinds with no
    // registered worker use the default timeout, as River's rescuer
    // uses the client timeout for unknown kinds.
    const horizons = new Map<string, bigint>();
    for (const kind of this.workersInternal.kinds()) {
      const definition = this.workersInternal.get(kind) as WorkerDefinition;
      let timeoutNs = jobTimeoutDefaultNs;
      try {
        timeoutNs =
          definition.timeout?.(new Job(new JobRow({ kind }), undefined)) ??
          jobTimeoutDefaultNs;
      } catch {
        timeoutNs = jobTimeoutDefaultNs;
      }
      horizons.set(
        kind,
        timeoutNs > rescueAfterDefaultNs ? timeoutNs : rescueAfterDefaultNs,
      );
    }
    const stuck = await this.executor.query(
      `SELECT ${jobColumns} FROM river_job
       WHERE state = 'running' AND attempted_at IS NOT NULL
         AND attempted_at < $1::timestamptz
       ORDER BY id LIMIT 1000`,
      [encodeTimestamptz(nowNs - rescueAfterDefaultNs)],
      ctx,
    );
    for (const rawRow of stuck.rows) {
      const row = decodeJobRow(rawRow);
      const horizon = horizons.get(row.kind) ?? rescueAfterDefaultNs;
      if (
        row.attemptedAt === null ||
        nowNs - row.attemptedAt <= horizon
      ) {
        continue;
      }
      const errorCount = (row.errors?.length ?? 0) + 1;
      const cancelAttempted = (() => {
        try {
          const metadata = jsonUnmarshal(row.metadata) as Record<
            string,
            unknown
          >;
          return typeof metadata["cancel_attempted_at"] === "string";
        } catch {
          return false;
        }
      })();
      const discarded = !cancelAttempted && row.attempt >= row.maxAttempts;
      const rescueError = new AttemptError({
        at: nowNs,
        attempt: row.attempt,
        error: "Stuck job rescued by JobRescuer",
        trace: "",
      });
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
           AND attempted_at = $2::timestamptz`,
        [
          row.id.toString(),
          encodeTimestamptz(row.attemptedAt),
          cancelAttempted
            ? jobStateCancelled
            : discarded
              ? jobStateDiscarded
              : jobStateRetryable,
          encodeTimestamptz(
            cancelAttempted || discarded
              ? row.scheduledAt
              : nextRetryNs(nowNs, errorCount, this.randomFloat),
          ),
          cancelAttempted || discarded ? encodeTimestamptz(nowNs) : null,
          attemptErrorJson(rescueError),
        ],
        ctx,
      );
    }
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
      this.running.get(id)?.controller.abort(
        new PortError("context canceled", { code: "Canceled" }),
      );
    }
  }

  private async fetchAvailable(
    ctx: AbortSignal,
    queue: string,
    maxToLock: number,
  ): Promise<JobRow[]> {
    const nowNs = this.clock.nowWallNs();
    const result = await this.executor.query(
      `WITH locked_jobs AS (
         SELECT id FROM river_job
         WHERE state = 'available' AND queue = $1
           AND scheduled_at <= $2::timestamptz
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
      [queue, encodeTimestamptz(nowNs), maxToLock, maxAttemptedBy, this.clientId],
      ctx,
    );
    return result.rows.map(decodeJobRow);
  }

  private startJob(ctx: AbortSignal, row: JobRow): void {
    const controller = new AbortController();
    const done = this.runJob(ctx, row, controller).catch((err: unknown) => {
      this.log("[jobs] job %d finalize failed: %v", row.id, err);
    });
    this.running.set(row.id, { id: row.id, queue: row.queue, controller, done });
    void done.finally(() => {
      this.running.delete(row.id);
    });
  }

  private async runJob(
    ctx: AbortSignal,
    row: JobRow,
    controller: AbortController,
  ): Promise<void> {
    const definition = this.workersInternal.get(row.kind);
    const metadataUpdates = new Map<string, string>();
    let workError: unknown = null;
    let hasError = false;
    if (definition === undefined) {
      hasError = true;
      workError = new PortError(
        sprintf("no worker registered for kind %q", row.kind),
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
        let timeoutNs = jobTimeoutDefaultNs;
        try {
          timeoutNs = definition.timeout?.(job) ?? jobTimeoutDefaultNs;
        } catch (err) {
          hasError = true;
          workError = err;
        }
        if (!hasError) {
          const timeoutSignal =
            timeoutNs > 0n
              ? AbortSignal.timeout(Number(timeoutNs / 1_000_000n))
              : null;
          const workSignal = AbortSignal.any(
            timeoutSignal === null
              ? [ctx, controller.signal]
              : [ctx, controller.signal, timeoutSignal],
          );
          workContexts.set(workSignal, {
            client: this,
            jobId: row.id,
            metadataUpdates,
          });
          try {
            await definition.work(workSignal, job);
          } catch (err) {
            hasError = true;
            workError = err;
          } finally {
            workContexts.delete(workSignal);
          }
        }
      }
    }
    await this.finalize(ctx, row, hasError ? workError : null, metadataUpdates);
  }

  private async finalize(
    ctx: AbortSignal,
    row: JobRow,
    workError: unknown,
    metadataUpdates: Map<string, string>,
  ): Promise<void> {
    const nowNs = this.clock.nowWallNs();
    let state: JobState;
    let scheduledAtNs = row.scheduledAt;
    let finalizedAtNs: bigint | null = null;
    let attempt = row.attempt;
    let errorJson: string | null = null;
    const cancelError = errorsAs(workError, JobCancelError);
    const snoozeError = errorsAs(workError, JobSnoozeError);
    if (workError === null) {
      state = jobStateCompleted;
      finalizedAtNs = nowNs;
    } else if (cancelError !== null) {
      state = jobStateCancelled;
      finalizedAtNs = nowNs;
      errorJson = attemptErrorJson(
        new AttemptError({
          at: nowNs,
          attempt: row.attempt,
          error: cancelError.message,
          trace: "",
        }),
      );
    } else if (snoozeError !== null) {
      attempt = Math.max(0, row.attempt - 1);
      scheduledAtNs = nowNs + snoozeError.duration;
      state =
        snoozeError.duration <= 0n ? jobStateAvailable : jobStateScheduled;
      const snoozes = readSnoozes(row.metadata);
      metadataUpdates.set("snoozes", String(snoozes + 1));
    } else if (row.attempt >= row.maxAttempts) {
      state = jobStateDiscarded;
      finalizedAtNs = nowNs;
      errorJson = attemptErrorJson(
        new AttemptError({
          at: nowNs,
          attempt: row.attempt,
          error: workError instanceof Error ? workError.message : String(workError),
          trace: "",
        }),
      );
    } else {
      state = jobStateRetryable;
      scheduledAtNs = nextRetryNs(
        nowNs,
        (row.errors?.length ?? 0) + 1,
        this.randomFloat,
      );
      // A retry due almost immediately is made available at once, as
      // River's scheduler would on its next pass.
      if (scheduledAtNs <= nowNs) state = jobStateAvailable;
      errorJson = attemptErrorJson(
        new AttemptError({
          at: nowNs,
          attempt: row.attempt,
          error: workError instanceof Error ? workError.message : String(workError),
          trace: "",
        }),
      );
    }
    const metadataMerge =
      metadataUpdates.size > 0
        ? "{" +
          [...metadataUpdates.entries()]
            .map(([key, value]) => `${jsonQuote(key)}:${value}`)
            .join(",") +
          "}"
        : null;
    // JobSetStateIfRunning semantics: a cancel requested while the
    // job ran turns a would-retry outcome into cancelled; completed
    // and discarded stand. The update is conditional on the row
    // still running, so a rescued row is never overwritten.
    await this.executor.query(
      `UPDATE river_job SET
         attempt = CASE
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN attempt ELSE $3::smallint END,
         errors = CASE WHEN $4::jsonb IS NULL THEN errors
                       ELSE array_append(errors, $4::jsonb) END,
         finalized_at = CASE
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN $7::timestamptz ELSE $5::timestamptz END,
         metadata = CASE WHEN $8::jsonb IS NULL THEN metadata
                         ELSE metadata || $8::jsonb END,
         scheduled_at = CASE
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN scheduled_at ELSE $6::timestamptz END,
         state = CASE
           WHEN $2::river_job_state IN ('available', 'retryable', 'scheduled')
                AND metadata ? 'cancel_attempted_at'
           THEN 'cancelled'::river_job_state ELSE $2::river_job_state END
       WHERE id = $1::bigint AND state = 'running'`,
      [
        row.id.toString(),
        state,
        attempt,
        errorJson,
        encodeTimestamptz(finalizedAtNs),
        encodeTimestamptz(scheduledAtNs),
        encodeTimestamptz(nowNs),
        metadataMerge,
      ],
      // Finalize must land even when the caller's context cancelled:
      // the row transition is the record of the attempt.
      new AbortController().signal,
    );
    void ctx;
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

function parseJobId(jobId: string): bigint {
  if (!/^[+-]?\d+$/.test(jobId)) {
    throw new PortError(sprintf("strconv.ParseInt: parsing %q: invalid syntax", jobId));
  }
  const value = BigInt(jobId);
  if (value > 2n ** 63n - 1n || value < -(2n ** 63n)) {
    throw new PortError(sprintf("strconv.ParseInt: parsing %q: value out of range", jobId));
  }
  return value;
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
// order, recording each in river_migration as Go's migrator does.
// The caller holds the river-migration advisory lock. Each version
// runs in its own transaction (004's ALTER TYPE ... ADD VALUE cannot
// share one with later use of the new value).
export async function migrateRiverSchema(
  ctx: AbortSignal,
  executor: Executor,
): Promise<void> {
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
