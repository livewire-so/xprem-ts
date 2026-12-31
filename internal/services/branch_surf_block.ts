// Port of internal/services/branch_surf_block.go.

import { base64RawUrlEncode } from "../gostd/encoding_base64.ts";
import { byteLength, trimSpace, utf8Bytes } from "../gostd/strings.ts";
import { parseFailedUpdateIds } from "../update/failed_ids.ts";
import {
  HeaderDictionary,
  maxHeaderDictionaryValue,
} from "./header_dictionary.ts";
import type { ServiceContext } from "./request_context.ts";
import type { UpdateRepository } from "./update_service.ts";

// surfBlockedHeader is the dictionary member holding the refusals,
// which the device echoes back as its own request header on every
// poll. That replay is what makes a refusal outlive the client's own
// crash report, which expires after a couple of healthy updates.
//
// serverDefinedHeadersHeader carries the whole dictionary, not just
// this member: it is written once per response, from one place.
export const surfBlockedHeader = "xprem-surf-blocked";
export const serverDefinedHeadersHeader = "expo-server-defined-headers";

// surfBlockToken names the exact update that crashed, not just its
// branch: a fix published to the same branch gets a new update id and
// is therefore served. Opaque on purpose: base64url of
// branch + NUL + updateId, so it can only ever be one token. Nothing
// decodes it — the token is compared, never read.
export function surfBlockToken(branchName: string, updateId: string): string {
  return base64RawUrlEncode(utf8Bytes(branchName + "\x00" + updateId));
}

// SurfBlockSet holds the surfBlockToken of every update this device
// must not be served on the branch it asked for.
export class SurfBlockSet {
  tokensInternal: Set<string> = new Set();

  contains(branchName: string, updateId: string): boolean {
    if (this.tokensInternal.size === 0) {
      return false;
    }
    return this.tokensInternal.has(surfBlockToken(branchName, updateId));
  }
}

// collectSurfBlocks gathers what this device must not be surfed onto,
// from its two sources. The verdicts it echoes back are already
// tokens; the crashes it reports are manifest UUIDs, a different
// identifier from the update id, which only the repository can
// resolve. An id that resolves to nothing tells us nothing, so it is
// skipped rather than failing the poll.
//
// Only called for a device whose surf was honoured AND that reported
// something, so these lookups stay off the steady-state path.
export async function collectSurfBlocks(
  ctx: ServiceContext,
  updateRepo: UpdateRepository,
  appId: string,
  surfBlockTokens: string,
  failedUpdateIdsRaw: string,
): Promise<SurfBlockSet> {
  const blocks = new SurfBlockSet();
  for (const token of parseSurfBlockTokens(surfBlockTokens)) {
    blocks.tokensInternal.add(token);
  }
  for (const failedId of parseFailedUpdateIds(failedUpdateIdsRaw) ?? []) {
    let failedUpdate;
    try {
      failedUpdate = await updateRepo.getUpdateByUUID(ctx.signal, appId, failedId);
    } catch {
      continue;
    }
    if (failedUpdate === null) {
      continue;
    }
    blocks.tokensInternal.add(
      surfBlockToken(failedUpdate.branch, failedUpdate.updateId),
    );
  }
  return blocks;
}

// maxSurfBlockTokens bounds how many verdicts a device carries.
export const maxSurfBlockTokens = 5;

// maxSurfBlockTokensRaw bounds the echoed header before it is split.
export const maxSurfBlockTokensRaw = 2048;

// parseSurfBlockTokens reads the verdicts a device echoes back,
// bounded on the input AND on the count. Anything that is not
// base64url is dropped.
export function parseSurfBlockTokens(raw: string): string[] {
  let bounded = raw;
  if (byteLength(bounded) > maxSurfBlockTokensRaw) {
    // Go slices bytes; a cut inside a multi-byte rune leaves invalid
    // UTF-8, which then fails the base64url check token-wise.
    bounded = new TextDecoder("utf-8", { fatal: false }).decode(
      utf8Bytes(bounded).slice(0, maxSurfBlockTokensRaw),
    );
  }
  const tokens: string[] = [];
  for (const part of bounded.split(",")) {
    const token = trimSpace(part);
    if (token === "") {
      continue;
    }
    if (!isBase64Url(token)) {
      continue;
    }
    tokens.push(token);
    if (tokens.length === maxSurfBlockTokens) {
      break;
    }
  }
  return tokens;
}

// setSurfBlocked contributes the verdict to the dictionary the
// response carries, keeping the ones the device already holds:
// expo-updates replaces its whole stored copy, so dropping the
// previous tokens would unblock the branches they name. Tokens are
// taken one at a time while the joined value still fits the member
// bound, oldest dropped first.
export function setSurfBlocked(
  dictionary: HeaderDictionary,
  carriedTokens: string,
  token: string,
): void {
  if (byteLength(token) > maxHeaderDictionaryValue) {
    return;
  }
  const tokens: string[] = [token];
  const seen = new Set<string>([token]);
  let size = byteLength(token);
  for (const carriedToken of parseSurfBlockTokens(carriedTokens)) {
    if (tokens.length === maxSurfBlockTokens) {
      break;
    }
    if (seen.has(carriedToken)) {
      continue;
    }
    if (size + 1 + byteLength(carriedToken) > maxHeaderDictionaryValue) {
      // Skipped, not stopped: one oversized entry must not discard
      // every legitimate verdict behind it.
      continue;
    }
    seen.add(carriedToken);
    tokens.push(carriedToken);
    size += 1 + byteLength(carriedToken);
  }
  dictionary.set(surfBlockedHeader, tokens.join(","));
}

// isBase64Url reports whether every byte is in the base64url alphabet.
export function isBase64Url(s: string): boolean {
  const bytes = utf8Bytes(s);
  for (const c of bytes) {
    if (
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2d ||
      c === 0x5f
    ) {
      continue;
    }
    return false;
  }
  return true;
}

// BlockedSurf is what a refused poll reports back so the response can
// carry the verdict and tell the app which branch it lost. token
// names the refused update; branchName is only for the message shown
// to the tester.
export class BlockedSurf {
  branchName = "";
  token = "";

  constructor(init?: Partial<BlockedSurf>) {
    Object.assign(this, init);
  }
}
