// Go path/filepath package (PORTING.md section 15): OS path
// semantics, kept separate from path.ts (POSIX/storage keys).
// Recorded divergence: the deployment targets are POSIX, so the OS
// separator is "/" and Windows volume/UNC/backslash semantics are
// not implemented; a backslash is an ordinary character here, as on
// Linux. If a Windows target ever appears this file, not callers,
// is where the semantics change.

import { PortError } from "../types/errors.ts";
import {
  pathBase,
  pathClean,
  pathDir,
  pathExt,
  pathIsAbs,
  pathJoin,
  pathSplit,
} from "./path.ts";

// filepath.Separator on POSIX targets.
export const filepathSeparator = "/";

export function filepathClean(path: string): string {
  return pathClean(path);
}

export function filepathSplit(path: string): [string, string] {
  return pathSplit(path);
}

export function filepathBase(path: string): string {
  return pathBase(path);
}

export function filepathDir(path: string): string {
  return pathDir(path);
}

export function filepathExt(path: string): string {
  return pathExt(path);
}

export function filepathIsAbs(path: string): boolean {
  return pathIsAbs(path);
}

export function filepathJoin(...elem: string[]): string {
  return pathJoin(...elem);
}

// filepath.VolumeName: always "" on POSIX.
export function filepathVolumeName(_path: string): string {
  return "";
}

// filepath.ToSlash / FromSlash: identity when the separator is "/".
export function filepathToSlash(path: string): string {
  return path;
}

export function filepathFromSlash(path: string): string {
  return path;
}

// filepath.IsLocal: lexical check that path stays within its
// directory tree (traversal predicate). "" and absolute paths are
// not local; "." is; "a/../b" is local because it never escapes.
export function filepathIsLocal(path: string): boolean {
  if (path === "" || filepathIsAbs(path)) return false;
  let depth = 0;
  for (const elem of path.split("/")) {
    if (elem === "" || elem === ".") continue;
    if (elem === "..") {
      depth--;
      if (depth < 0) return false;
    } else {
      depth++;
    }
  }
  return true;
}

// filepath.Rel: lexical relative path from basepath to targpath.
// Throws PortError with Go's message when one is absolute and the
// other is not.
export function filepathRel(basepath: string, targpath: string): string {
  const base = filepathClean(basepath);
  const targ = filepathClean(targpath);
  if (base === targ) return ".";
  if (filepathIsAbs(base) !== filepathIsAbs(targ)) {
    throw new PortError(
      `Rel: can't make ${targpath} relative to ${basepath}`,
    );
  }
  const baseElems = base === "." ? [] : base.split("/").filter((e) => e !== "");
  const targElems = targ === "." ? [] : targ.split("/").filter((e) => e !== "");
  let i = 0;
  while (
    i < baseElems.length &&
    i < targElems.length &&
    baseElems[i] === targElems[i]
  ) {
    i++;
  }
  // A remaining ".." in base cannot be walked up lexically.
  if (baseElems.slice(i).includes("..")) {
    throw new PortError(
      `Rel: can't make ${targpath} relative to ${basepath}`,
    );
  }
  const parts: string[] = [];
  for (let j = i; j < baseElems.length; j++) parts.push("..");
  parts.push(...targElems.slice(i));
  return parts.length === 0 ? "." : parts.join("/");
}
