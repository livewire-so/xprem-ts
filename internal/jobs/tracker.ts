// Port of internal/jobs/tracker.go.

import { configLogger } from "../../config/config.ts";
import { jsonDecode, jsonQuote } from "../gostd/encoding_json.ts";
import { clientFromContext, recordOutput, type JobRow } from "./client.ts";
import { outputBytesOf } from "./status.ts";

export class Output {
  processed = 0;
  succeeded = 0;
  warnings: string[] | null = null;

  constructor(init?: Partial<Output>) {
    Object.assign(this, init);
  }
}

// marshalOutput is Go's json.Marshal of Output: field order as declared,
// warnings omitted when empty (omitempty on a slice).
export function marshalOutput(output: Output): string {
  let json =
    `{"processed":${output.processed},"succeeded":${output.succeeded}`;
  if (output.warnings !== null && output.warnings.length > 0) {
    json += `,"warnings":[${output.warnings.map(jsonQuote).join(",")}]`;
  }
  return json + "}";
}

export function outputOf(job: JobRow): Output {
  const out = new Output();
  const raw = outputBytesOf(job);
  if (raw === null) return out;

  const decoded = { processed: 0n, succeeded: 0n, warnings: out.warnings };
  try {
    jsonDecode(raw, (d) => d.readStruct(decoded, "Output", "jobs.Output", [
      {
        name: "processed",
        decode: (field, target) => { target.processed = field.readInt64(target.processed, "int"); },
      },
      {
        name: "succeeded",
        decode: (field, target) => { target.succeeded = field.readInt64(target.succeeded, "int"); },
      },
      {
        name: "warnings",
        decode: (field, target) => {
          target.warnings = field.readSlice(
            target.warnings, "[]string", () => "", (item, current) => item.readString(current),
          );
        },
      },
    ]));
  } catch {
    // Go ignores the decode error and returns the partially populated struct.
  }
  // Keep the existing numeric Output API. Valid int64 counters outside
  // the safe integer range round on conversion to a JavaScript number.
  out.processed = Number(decoded.processed);
  out.succeeded = Number(decoded.succeeded);
  out.warnings = decoded.warnings;
  return out;
}

// Tracker counts a job's work items and persists each move as the job's output.
export class Tracker {
  jobId: bigint;
  private out: Output = new Output();
  // Intentional divergence: persists are serialized through this chain. Concurrent
  // succeed/skip calls capture snapshots synchronously, but their
  // jobUpdate round-trips could otherwise land out of order and an
  // older output would overwrite a newer one.
  private persistChain: Promise<void> = Promise.resolve();

  constructor(jobId: bigint) {
    this.jobId = jobId;
  }

  async succeed(ctx: AbortSignal): Promise<void> {
    // The critical section stays synchronous (PORTING.md section 6): the
    // counter move is atomic on the event loop, the persist awaits after.
    this.out.processed++;
    this.out.succeeded++;
    const current = this.snapshot();
    await this.persist(ctx, current);
  }

  async skip(ctx: AbortSignal, reason: string): Promise<void> {
    this.out.processed++;
    this.out.warnings = [...(this.out.warnings ?? []), reason];
    const current = this.snapshot();
    await this.persist(ctx, current);
  }

  output(): Output {
    return this.snapshot();
  }

  private snapshot(): Output {
    // Go copies the struct; the warnings slice header copies with it, so
    // the backing array stays shared. skip() replaces the array rather
    // than appending in place, so an earlier snapshot never grows.
    return new Output({
      processed: this.out.processed,
      succeeded: this.out.succeeded,
      warnings: this.out.warnings,
    });
  }

  private persist(ctx: AbortSignal, current: Output): Promise<void> {
    const run = this.persistChain.then(() => this.persistNow(ctx, current));
    // A failed persist logs inside persistNow; the chain itself
    // never rejects, so one failure cannot wedge later persists.
    this.persistChain = run.catch(() => undefined);
    return run;
  }

  private async persistNow(ctx: AbortSignal, current: Output): Promise<void> {
    // No client in the context means the body runs outside River, as in unit tests.
    const client = clientFromContext(ctx);
    if (client === null) {
      return;
    }
    try {
      recordOutput(ctx, marshalOutput(current));
    } catch (err) {
      configLogger().printf(
        "[jobs] job %d could not record progress: %v",
        this.jobId,
        err,
      );
      return;
    }
    try {
      await client.jobUpdate(ctx, this.jobId, {});
    } catch (err) {
      configLogger().printf(
        "[jobs] job %d could not persist progress: %v",
        this.jobId,
        err,
      );
    }
  }
}

export function newTracker(jobId: bigint): Tracker {
  return new Tracker(jobId);
}
