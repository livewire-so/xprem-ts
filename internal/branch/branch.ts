// Divergence note (sibling dependency): providers/expo/expo.ts is a
// sibling shard that has not landed in this worktree, so this file
// cannot load yet. The assumed signatures are kept as-is -
// fetchBranches(appId): Promise<string[]>, createBranch(appId,
// branch): Promise<void>, failures thrown - and loading evidence is
// deferred to the integration stage, where any signature drift is
// reconciled there, not guessed here.
import { stringInSlice } from "../helpers/string.ts";
import { fetchBranches, createBranch } from "../providers/expo/expo.ts";

export async function upsertBranch(appId: string, branch: string): Promise<void> {
  const branches = await fetchBranches(appId);
  // A nil branch list (Go nil []string, null here) contains nothing,
  // so the branch is created - stringInSlice carries that guard.
  if (!stringInSlice(branch, branches)) {
    await createBranch(appId, branch);
  }
}
