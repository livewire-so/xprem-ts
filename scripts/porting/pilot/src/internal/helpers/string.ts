export function stringInSlice(a: string, list: string[] | null): boolean {
  for (const b of list ?? []) {
    if (b === a) {
      return true;
    }
  }
  return false;
}

export function stringOrNil(s: string): string | null {
  if (s === "") {
    return null;
  }
  return s;
}
