// Port of internal/objectstore/local.go. The filesystem itself is a
// platform seam (mirrored code has no node:fs, PORTING.md sections
// 12/15); every object-store semantic above it — key validation,
// temp-file-plus-rename atomicity, permission modes, directory
// pruning, listing shape — lives here and is tested over a real
// filesystem through the seam.

import { errorf } from "../gostd/fmt.ts";
import {
  filepathClean,
  filepathDir,
  filepathFromSlash,
  filepathJoin,
  filepathRel,
  filepathSeparator,
  filepathToSlash,
} from "../gostd/path_filepath.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { PortError, errorsAs, joinErrors } from "../types/errors.ts";
import {
  bucketFile,
  cancelBodyQuietly,
  objectStoreDeps,
  requirePrefix,
  validateKey,
  type BucketFile,
  type Store,
  type UploadRequest,
} from "./store.ts";

// LocalNotExistError is os.IsNotExist at the seam: the platform
// client throws it (or wraps it in causes) for ENOENT and nothing
// else.
export class LocalNotExistError extends PortError {}

function isNotExist(err: unknown): boolean {
  return errorsAs(err, LocalNotExistError) !== null;
}

// compareNamesBytewise is Go string order over UTF-8 bytes, the
// os.ReadDir sort. JS "<" compares UTF-16 code units, which orders
// an astral character (lead surrogate D800-DBFF) before U+E000
// even though its UTF-8 bytes (F0...) sort after (EE...).
function compareNamesBytewise(a: string, b: string): number {
  const bytesA = utf8Bytes(a);
  const bytesB = utf8Bytes(b);
  const shared = Math.min(bytesA.length, bytesB.length);
  for (let i = 0; i < shared; i++) {
    if (bytesA[i] !== bytesB[i]) {
      return bytesA[i] - bytesB[i];
    }
  }
  return bytesA.length - bytesB.length;
}

function sortedEntries(entries: LocalDirEntry[]): LocalDirEntry[] {
  return [...entries].sort((a, b) => compareNamesBytewise(a.name, b.name));
}

export interface LocalFileStat {
  // Whether the (possibly symlink-resolved, see stat/lstat below)
  // path is a directory.
  isDir: boolean;
  // Modification time, bigint Unix nanoseconds.
  modTimeNs: bigint;
}

export interface LocalDirEntry {
  name: string;
  // DirEntry semantics: a symlink to a directory is not a
  // directory (Go filepath.WalkDir does not follow symlinks).
  isDir: boolean;
}

export interface LocalFileHandle {
  write(chunk: Uint8Array): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
  chmod(mode: number): Promise<void>;
}

// LocalFileSystem is the os.* surface local.go uses. Contract:
// - stat/lstat/openRead/readDir/remove throw LocalNotExistError
//   for a missing path; other failures throw with the OS message.
// - stat is os.Stat: it follows symlinks, so exists() answers for
//   the link target (a dangling symlink does not exist). lstat is
//   os.Lstat, for the WalkDir listing that must not follow links.
// - openRead stats the opened file (Go file.Stat after os.Open); a
//   stat failure throws with the file already closed. The returned
//   stream owns the descriptor: reading to EOF or cancelling closes
//   it. close() is idempotent and closes the descriptor even when
//   the stream is unread or locked.
// - mkdirAll is os.MkdirAll: existing directories keep their mode,
//   created ones get mode subject to umask.
// - createTemp is os.CreateTemp(dir, prefix+"*"): the file is
//   created 0600, uniquely named with the prefix.
// - readDir is os.ReadDir: entries sorted by filename in bytewise
//   (UTF-8) order — Go string order, not locale order and not
//   UTF-16 code-unit order. The store re-sorts bytewise as a
//   backstop, but the seam must already return this order.
// - remove is os.Remove (empty directories only), removeAll is
//   os.RemoveAll (missing path is not an error), rename is
//   os.Rename (atomic within the directory).
export interface LocalFileSystem {
  stat(path: string): Promise<LocalFileStat>;
  lstat(path: string): Promise<LocalFileStat>;
  openRead(path: string): Promise<{
    stream: ReadableStream<Uint8Array>;
    modTimeNs: bigint;
    close(): Promise<void>;
  }>;
  mkdirAll(path: string, mode: number): Promise<void>;
  createTemp(
    dir: string,
    prefix: string,
  ): Promise<{ path: string; handle: LocalFileHandle }>;
  remove(path: string): Promise<void>;
  removeAll(path: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readDir(path: string): Promise<LocalDirEntry[]>;
}

// Go's localStore; exported only because store.ts is a separate
// module (recorded rename).
export class LocalStore implements Store {
  root: string;
  // private keeps the directories 0700 and the files 0600, for
  // destinations holding personal data. Otherwise files are 0644,
  // readable by a web server.
  private: boolean;

  constructor(partial?: Partial<LocalStore>) {
    this.root = partial?.root ?? "";
    this.private = partial?.private ?? false;
  }

  private fs(): LocalFileSystem {
    const fs = objectStoreDeps().localFs;
    if (fs === undefined) {
      throw new PortError(
        "local store: filesystem seam not configured (platform LocalFileSystem not wired)",
      );
    }
    return fs;
  }

  private path(key: string): string {
    if (this.root === "") {
      throw new PortError("local store: directory not set");
    }
    if (key === "") {
      return this.root;
    }
    try {
      validateKey(key);
    } catch (err) {
      throw errorf("invalid object key: %w", err);
    }
    return filepathJoin(this.root, filepathFromSlash(key));
  }

  async exists(_ctx: AbortSignal, key: string): Promise<boolean> {
    // Key validation (path) runs before the filesystem seam is
    // consulted, in every method: an escaping key is refused with
    // the same error whether or not the platform client is wired,
    // as Go validates before touching os.*.
    const path = this.path(key);
    try {
      // os.Stat semantics: symlinks are followed, so a dangling
      // link reports false and a link to a file reports true.
      await this.fs().stat(path);
    } catch (err) {
      if (isNotExist(err)) {
        return false;
      }
      throw err;
    }
    return true;
  }

  async get(_ctx: AbortSignal, key: string): Promise<BucketFile | null> {
    const path = this.path(key);
    let opened: Awaited<ReturnType<LocalFileSystem["openRead"]>>;
    try {
      opened = await this.fs().openRead(path);
    } catch (err) {
      if (isNotExist(err)) {
        return null;
      }
      throw err;
    }
    // BucketFile.close() is the opened file's close: the caller
    // releasing the file closes the descriptor, unread or not.
    return bucketFile(opened.stream, opened.modTimeNs, () => opened.close());
  }

  // put streams body into a temporary file next to the target and
  // renames it into place, so an interrupted write leaves nothing at
  // the key. The store owns body in every outcome: any failure —
  // key validation, an unwired seam, mkdir/temp/chmod, the copy
  // itself, sync/close, rename — cancels the body reader so its
  // producer stops instead of writing into a dead upload.
  async put(
    _ctx: AbortSignal,
    key: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      // Validation order matches Go: path (root, then key) before
      // any filesystem work.
      const target = this.path(key);
      const fs = this.fs();
      const dirMode = this.private ? 0o700 : 0o777; // os.ModePerm
      await fs.mkdirAll(filepathDir(target), dirMode);
      const tmp = await fs.createTemp(filepathDir(target), ".upload-");
      try {
        if (!this.private) {
          try {
            await tmp.handle.chmod(0o644);
          } catch (err) {
            await tmp.handle.close().catch(() => undefined);
            throw err;
          }
        }
        let copyErr: unknown = null;
        try {
          reader = body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            await tmp.handle.write(value);
          }
        } catch (err) {
          copyErr = err;
        }
        // Go runs Sync and Close even after a copy failure and joins
        // all three errors; the rename happens only when all succeed.
        let syncErr: unknown = null;
        try {
          await tmp.handle.sync();
        } catch (err) {
          syncErr = err;
        }
        let closeErr: unknown = null;
        try {
          await tmp.handle.close();
        } catch (err) {
          closeErr = err;
        }
        const joined = joinErrors(copyErr, syncErr, closeErr);
        if (joined !== null) {
          throw joined;
        }
        await fs.rename(tmp.path, target);
      } finally {
        // Go's defer os.Remove(tmp.Name()): after a successful rename
        // the temp name no longer exists and the error is discarded.
        await fs.remove(tmp.path).catch(() => undefined);
      }
    } catch (err) {
      if (reader !== null) {
        await reader.cancel().catch(() => undefined);
      } else {
        await cancelBodyQuietly(body);
      }
      throw err;
    }
  }

  // delete also removes the directories the key leaves empty, since
  // a directory is not an object and must not be listed as a prefix.
  async delete(_ctx: AbortSignal, key: string): Promise<void> {
    const path = this.path(key);
    const fs = this.fs();
    try {
      await fs.remove(path);
    } catch (err) {
      if (!isNotExist(err)) {
        throw err;
      }
    }
    const root = filepathClean(this.root);
    for (
      let dir = filepathDir(path);
      dir.startsWith(root + filepathSeparator);
      dir = filepathDir(dir)
    ) {
      try {
        await fs.remove(dir);
      } catch {
        return;
      }
    }
  }

  async deletePrefix(_ctx: AbortSignal, prefix: string): Promise<void> {
    requirePrefix(prefix);
    const path = this.path(prefix);
    await this.fs().removeAll(path);
  }

  async copy(ctx: AbortSignal, from: string, to: string): Promise<void> {
    // Go order: validate from, open it, then Put validates to. A
    // failed put cancels the source stream (put owns its body);
    // the close here is the descriptor backstop either way.
    const source = this.path(from);
    const fs = this.fs();
    const opened = await fs.openRead(source);
    try {
      await this.put(ctx, to, opened.stream);
    } finally {
      await opened.close().catch(() => undefined);
    }
  }

  async list(_ctx: AbortSignal, prefix: string): Promise<string[] | null> {
    const dir = this.path(prefix);
    const fs = this.fs();
    let keys: string[] | null = null;
    // filepath.WalkDir: lexical (bytewise) order, depth-first,
    // symlinks not followed — hence lstat, while exists() follows
    // links with stat. A missing root is an empty listing, not an
    // error; any other walk error aborts with the keys gathered so
    // far discarded by the caller-visible throw (Go returns keys,
    // err).
    const walk = async (path: string): Promise<void> => {
      let stat: LocalFileStat;
      try {
        stat = await fs.lstat(path);
      } catch (err) {
        if (isNotExist(err) && path === dir) {
          return;
        }
        throw err;
      }
      if (!stat.isDir) {
        const rel = filepathRel(this.root, path);
        (keys ??= []).push(filepathToSlash(rel));
        return;
      }
      const entries = sortedEntries(await fs.readDir(path));
      for (const entry of entries) {
        await walk(filepathJoin(path, entry.name));
      }
    };
    await walk(dir);
    return keys;
  }

  async listPrefixes(
    _ctx: AbortSignal,
    prefix: string,
  ): Promise<string[] | null> {
    const dir = this.path(prefix);
    let entries: LocalDirEntry[];
    try {
      entries = await this.fs().readDir(dir);
    } catch (err) {
      if (isNotExist(err)) {
        return null;
      }
      throw err;
    }
    let names: string[] | null = null;
    for (const entry of sortedEntries(entries)) {
      if (entry.isDir) {
        (names ??= []).push(entry.name);
      }
    }
    return names;
  }

  // presignPut has no answer on a filesystem: local uploads go
  // through the server's own upload route.
  async presignPut(
    _ctx: AbortSignal,
    _key: string,
  ): Promise<UploadRequest> {
    throw new PortError(
      "local store: uploads go through the server's upload route",
    );
  }
}
