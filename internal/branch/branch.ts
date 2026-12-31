import { stringInSlice } from "../helpers/string.ts";
import { fetchBranches, createBranch } from "../providers/expo/expo.ts";

export async function upsertBranch(appId: string, branch: string): Promise<void> {
  const branches = await fetchBranches(appId);
  if (!stringInSlice(branch, branches)) {
    await createBranch(appId, branch);
  }
}
