// unicode package predicates (PORTING.md sections 3, D-20).
//
// Go predicates are defined over Unicode category tables. The exact sets
// (IsSpace, IsControl) are ported as tables; the category predicates use
// the platform Unicode property escapes, which track a close Unicode
// version to Go's table. Where Go and the platform could disagree on a
// newly-assigned code point, the Go table wins in principle - recorded
// here as the known divergence surface, not hidden per call site.

// unicode.IsSpace: the Latin-1 space characters plus the Unicode space
// category. This is the strings.TrimSpace / strings.Fields predicate;
// JS trim() trims a different set (it also trims U+FEFF, and misses
// U+0085), so it must not be substituted.
const SPACE_CODE_POINTS = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
  0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

export function isSpace(codePoint: number): boolean {
  return SPACE_CODE_POINTS.has(codePoint);
}

// unicode.IsControl: category Cc. All control characters are < 0x100 in
// Go's table (0x00-0x1f and 0x7f-0x9f); Cf format characters such as
// U+200B are not control.
export function isControl(codePoint: number): boolean {
  return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
}

const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;
// unicode.IsPrint: categories L, M, N, P, S plus the ASCII space; other
// Zs characters (NBSP, U+3000, ...) are not printable. This is the
// strconv.Quote / fmt %q printability table (PORTING.md section 3).
const PRINT = /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u;
// unicode.IsGraphic: L, M, N, P, S, Zs.
const GRAPHIC = /[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/u;

function isValidRune(codePoint: number): boolean {
  return (
    Number.isInteger(codePoint) &&
    codePoint >= 0 &&
    codePoint <= 0x10ffff &&
    !(codePoint >= 0xd800 && codePoint <= 0xdfff)
  );
}

export function isLetter(codePoint: number): boolean {
  return isValidRune(codePoint) && LETTER.test(String.fromCodePoint(codePoint));
}

// unicode.IsDigit is category Nd only (decimal digits), not all of N:
// superscripts and roman numerals are not digits in Go.
export function isDigit(codePoint: number): boolean {
  return isValidRune(codePoint) && DIGIT.test(String.fromCodePoint(codePoint));
}

export function isPrint(codePoint: number): boolean {
  if (codePoint === 0x20) return true;
  return isValidRune(codePoint) && PRINT.test(String.fromCodePoint(codePoint));
}

export function isGraphic(codePoint: number): boolean {
  return isValidRune(codePoint) && GRAPHIC.test(String.fromCodePoint(codePoint));
}
