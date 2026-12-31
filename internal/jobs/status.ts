// Port of internal/jobs/status.go.

import { jsonDecode } from "../gostd/encoding_json.ts";
import {
  jobStateCancelled,
  jobStateCompleted,
  jobStateDiscarded,
  jobStateRunning,
  type JobRow,
} from "./client.ts";

export const stateRunning = "running";
export const stateDone = "done";
export const stateFailed = "failed";
export const stateCanceled = "canceled";

// uiState maps a job's River state to the dashboard vocabulary; a job waiting
// for a retry counts as running.
export function uiState(job: JobRow): string {
  switch (job.state) {
    case jobStateCompleted:
      return stateDone;
    case jobStateCancelled:
      return stateCanceled;
    case jobStateDiscarded:
      return stateFailed;
    default:
      return stateRunning;
  }
}

// lastError is empty until the job is discarded: earlier errors only mean a
// retry is coming.
export function lastError(job: JobRow): string {
  if (job.state !== jobStateDiscarded || (job.errors?.length ?? 0) === 0) {
    return "";
  }
  const errors = job.errors as NonNullable<JobRow["errors"]>;
  return errors[errors.length - 1].error;
}

export function cancelRequested(job: JobRow): boolean {
  if (job.state !== jobStateRunning) {
    return false;
  }
  const metadata = { cancelAttemptedAt: null as string | null };
  try {
    jsonDecode(job.metadata, (d) => d.readStruct(metadata, "", "struct", [{
      name: "cancel_attempted_at",
      decode: (field, target) => {
        target.cancelAttemptedAt = field.readPointer(
          target.cancelAttemptedAt, () => "", (value, current) => value.readString(current),
        );
      },
    }]));
    return metadata.cancelAttemptedAt !== null;
  } catch {
    return false;
  }
}

// outputBytesOf is rivertype.JobRow.Output: the last matching raw JSON
// value, including a literal null, with the stored token bytes intact.
export function outputBytesOf(job: JobRow): Uint8Array | null {
  const metadata = { output: null as Uint8Array | null };
  try {
    jsonDecode(job.metadata, (d) => d.readStruct(metadata, "metadataWithOutput", "struct", [{
      name: "output",
      decode: (field, target) => { target.output = field.readRaw(target.output); },
    }]));
    return metadata.output;
  } catch {
    return null;
  }
}
