// matchPattern reports whether name matches pattern, "*" standing for any run
// of characters, empty included. The empty pattern matches no name. Branch
// names cannot contain "*", so a pattern without one is never ambiguous with a
// literal name. Callers normalize with collapseWildcards first.
export function matchPattern(pattern: string, name: string): boolean {
  if (pattern === "") return false;
  if (!pattern.includes("*")) return pattern === name;
  const segments = pattern.split("*");
  const prefix = segments[0], suffix = segments[segments.length - 1];
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  // The anchors must not overlap: "ab*ba" does not match "aba".
  if (prefix.length + suffix.length > name.length) return false;
  let rest = name.slice(prefix.length, name.length - suffix.length);
  // Inner segments must appear in order; leftmost occurrence is enough.
  for (const segment of segments.slice(1, -1)) {
    const index = rest.indexOf(segment);
    if (index < 0) return false;
    rest = rest.slice(index + segment.length);
  }
  return true;
}

// collapseWildcards rewrites any run of "*" as a single one, so that patterns
// naming the same set of branches compare equal.
export function collapseWildcards(pattern: string): string {
  while (pattern.includes("**")) pattern = pattern.replaceAll("**", "*");
  return pattern;
}
