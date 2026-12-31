// Port of internal/jobs/status.go.

import { jsonUnmarshal } from "../gostd/encoding_json.ts";
import { utf8Bytes } from "../gostd/strings.ts";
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
  let metadata: unknown;
  try {
    metadata = jsonUnmarshal(job.metadata);
  } catch {
    return false;
  }
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    return false;
  }
  // Go decodes into a struct with a *string field: a present JSON null
  // leaves the pointer nil, and a non-string value is a decode error,
  // which Go answers false. Only a string counts as requested.
  const value = (metadata as Record<string, unknown>)["cancel_attempted_at"];
  return typeof value === "string";
}

// outputBytesOf is rivertype.JobRow.Output: the raw JSON payload recorded
// under the metadata "output" key, or null when none was recorded or the
// metadata does not decode. Kept here beside its status readers; the
// tracker writes the same key through the client.
export function outputBytesOf(job: JobRow): Uint8Array | null {
  let metadata: unknown;
  try {
    metadata = jsonUnmarshal(job.metadata);
  } catch {
    return null;
  }
  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    return null;
  }
  const output = (metadata as Record<string, unknown>)["output"];
  if (output === undefined || output === null) {
    return null;
  }
  // Go returns the RawMessage bytes as stored. The executor hands jsonb
  // back parsed or as normalized text, so re-encoding the parsed value
  // is the normalized form either way (the pgdb decodeBytes rule).
  return utf8Bytes(JSON.stringify(output));
}
