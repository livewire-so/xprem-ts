// stringInSlice mirrors helpers.StringInSlice. A Go nil slice ranges
// zero times, so a null/undefined list (the nil-slice representation,
// PORTING.md section 4) contains nothing rather than throwing -
// callers such as branch.upsertBranch pass a provider result that may
// be nil where Go would hand them a nil []string.
export function stringInSlice(
  a: string,
  list: readonly string[] | null | undefined,
): boolean {
  if (list === null || list === undefined) return false;
  for (const b of list) {
    if (b === a) return true;
  }
  return false;
}

export function stringOrNil(s: string): string | null {
  if (s === "") return null;
  return s;
}
