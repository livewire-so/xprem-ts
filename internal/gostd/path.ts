// Go path package (PORTING.md section 15): always slash-separated
// POSIX semantics, independent of the host OS. Kept separate from
// path_filepath.ts even where the current OS separator is also "/":
// path.Join on a storage key must never pick up OS rules.

// path.Clean: lexical cleaning only; "" becomes ".".
export function pathClean(path: string): string {
  if (path === "") return ".";
  const rooted = path.startsWith("/");
  const out: string[] = [];
  for (const elem of path.split("/")) {
    if (elem === "" || elem === ".") continue;
    if (elem === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!rooted) {
        out.push("..");
      }
      continue;
    }
    out.push(elem);
  }
  const joined = (rooted ? "/" : "") + out.join("/");
  if (joined === "") return ".";
  return joined;
}

// path.Split: split after the last slash.
export function pathSplit(path: string): [string, string] {
  const i = path.lastIndexOf("/");
  if (i < 0) return ["", path];
  return [path.slice(0, i + 1), path.slice(i + 1)];
}

// path.Base: last element; "" -> ".", "/" -> "/".
export function pathBase(path: string): string {
  if (path === "") return ".";
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  if (end === 0) return "/";
  const trimmed = path.slice(0, end);
  const i = trimmed.lastIndexOf("/");
  return i < 0 ? trimmed : trimmed.slice(i + 1);
}

// path.Dir: all but the last element, cleaned.
export function pathDir(path: string): string {
  const [dir] = pathSplit(path);
  return pathClean(dir);
}

// path.Ext: suffix from the final dot in the final element.
export function pathExt(path: string): string {
  for (let i = path.length - 1; i >= 0 && path[i] !== "/"; i--) {
    if (path[i] === ".") return path.slice(i);
  }
  return "";
}

export function pathIsAbs(path: string): boolean {
  return path.startsWith("/");
}

// path.Join: join with slashes and Clean; empty elements ignored,
// all-empty yields "".
export function pathJoin(...elem: string[]): string {
  const nonEmpty = elem.filter((e) => e !== "");
  if (nonEmpty.length === 0) return "";
  return pathClean(nonEmpty.join("/"));
}
