// Go sort and slices ordering (PORTING.md section 3). Slice and
// SliceStable take values here because a JS comparator cannot recover
// the current indices of duplicate values. Array.sort is stable, also
// for the entry points where Go leaves equal-key order unspecified.

import { stringCompare } from "./strings.ts";

export function sortStrings(x: string[]): void {
  x.sort(stringCompare);
}

export function sortSlice<T>(x: T[], less: (a: T, b: T) => boolean): void {
  x.sort((a, b) => less(a, b) ? -1 : less(b, a) ? 1 : 0);
}

export function sortSliceStable<T>(x: T[], less: (a: T, b: T) => boolean): void {
  sortSlice(x, less);
}

export function sortFunc<T>(x: T[], cmp: (a: T, b: T) => number): void {
  x.sort((a, b) => {
    const order = cmp(a, b);
    return order < 0 ? -1 : order > 0 ? 1 : 0;
  });
}

export function sortStableFunc<T>(x: T[], cmp: (a: T, b: T) => number): void {
  sortFunc(x, cmp);
}

export function sortedStrings(x: Iterable<string>): string[] {
  const out = [...x];
  sortStrings(out);
  return out;
}

export function sortSearch(n: number, f: (i: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (f(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function sortSearchStrings(x: string[], target: string): number {
  return sortSearch(x.length, (i) => stringCompare(x[i], target) >= 0);
}
