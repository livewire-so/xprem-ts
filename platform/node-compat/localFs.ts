// Shared Node-API filesystem implementations behind the mirrored
// seams: objectstore LocalFileSystem (local bucket driver), bucket
// MigrationFs (v2 layout migration walks), the key-store PEM reader,
// and the dashboard-assets reader. This directory is the one home
// for code written against the node:* surface that both Node and
// Bun provide (Bun through its Node compatibility layer, subject to
// the stage-6 conformance gate like the Redis socket adapter);
// platform/node/ and platform/bun/ hold only re-export wrappers,
// so no runtime imports another runtime's directory (PORTING.md
// section 12). Nothing here may use Bun.* or Deno.*: the shared
// surface is exactly what both runtimes implement.
//
// Error contract: a missing path throws LocalNotExistError (Go
// os.IsNotExist) with Go's os error text; other failures throw with
// the OS message. Directory entries come back in Go os.ReadDir
// order (bytewise over UTF-8 filenames), with lstat isDir semantics
// so a symlink to a directory is never treated as a directory.

import {
  lstat,
  mkdir,
  open as fsOpen,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import type { MigrationFs } from "../../internal/bucket/bucket.ts";
import {
  LocalNotExistError,
  type LocalDirEntry,
  type LocalFileHandle,
  type LocalFileStat,
  type LocalFileSystem,
} from "../../internal/objectstore/local.ts";
import type { DashboardAssetsDeps } from "../../internal/router/routes_dashboard_assets.ts";
import { PortError } from "../../internal/types/errors.ts";

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === "ENOENT"
  );
}

function notExist(path: string): LocalNotExistError {
  return new LocalNotExistError(`open ${path}: no such file or directory`);
}

function rethrow(path: string, err: unknown): never {
  if (isEnoent(err)) throw notExist(path);
  throw err;
}

function compareNamesBytewise(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

let tempCounter = 0;

export class NodeLocalFileSystem implements LocalFileSystem {
  async stat(path: string): Promise<LocalFileStat> {
    try {
      const info = await stat(path, { bigint: true });
      return {
        isDir: info.isDirectory(),
        modTimeNs: info.mtimeNs,
      };
    } catch (err) {
      rethrow(path, err);
    }
  }

  async lstat(path: string): Promise<LocalFileStat> {
    try {
      const info = await lstat(path, { bigint: true });
      return {
        isDir: info.isDirectory(),
        modTimeNs: info.mtimeNs,
      };
    } catch (err) {
      rethrow(path, err);
    }
  }

  async openRead(path: string): Promise<{
    stream: ReadableStream<Uint8Array>;
    modTimeNs: bigint;
    close(): Promise<void>;
  }> {
    // Open first, then stat the opened file (Go file.Stat after
    // os.Open); a stat failure closes the descriptor before throwing.
    let handle;
    try {
      handle = await fsOpen(path, "r");
    } catch (err) {
      rethrow(path, err);
    }
    let modTimeNs: bigint;
    try {
      modTimeNs = (await handle.stat({ bigint: true })).mtimeNs;
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
    const nodeStream = handle.createReadStream();
    const stream = Readable.toWeb(
      nodeStream,
    ) as ReadableStream<Uint8Array>;
    let closed = false;
    return {
      stream,
      modTimeNs,
      close: async () => {
        if (closed) return;
        closed = true;
        // Destroying the node stream closes the descriptor even
        // while the web stream is locked or unread.
        nodeStream.destroy();
        await handle.close().catch(() => undefined);
      },
    };
  }

  async mkdirAll(path: string, mode: number): Promise<void> {
    await mkdir(path, { recursive: true, mode });
  }

  async createTemp(
    dir: string,
    prefix: string,
  ): Promise<{ path: string; handle: LocalFileHandle }> {
    for (;;) {
      const path = join(dir, `${prefix}${process.pid}-${tempCounter++}`);
      try {
        const handle = await fsOpen(path, "wx", 0o600);
        return {
          path,
          handle: {
            write: async (chunk) => {
              await handle.write(chunk);
            },
            sync: async () => {
              await handle.sync();
            },
            close: async () => {
              await handle.close();
            },
            chmod: async (mode) => {
              await handle.chmod(mode);
            },
          },
        };
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
      }
    }
  }

  async remove(path: string): Promise<void> {
    try {
      await rm(path, { recursive: false });
    } catch (err) {
      if ((err as { code?: string }).code === "ERR_FS_EISDIR") {
        await rmdir(path);
        return;
      }
      rethrow(path, err);
    }
  }

  async removeAll(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await rename(oldPath, newPath);
  }

  async readDir(path: string): Promise<LocalDirEntry[]> {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries
        .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }))
        .sort((a, b) => compareNamesBytewise(a.name, b.name));
    } catch (err) {
      rethrow(path, err);
    }
  }
}

export const nodeLocalFileSystem = new NodeLocalFileSystem();

// MigrationFs over the same surface. readDir keeps lstat semantics
// (DirEntry.IsDir): a symlink to a directory reports isDir=false and
// is never renamed as a branch. stat follows links (os.Stat).
export const nodeMigrationFs: MigrationFs = {
  async readDir(path) {
    return nodeLocalFileSystem.readDir(path);
  },
  async mkdirAll(path) {
    await mkdir(path, { recursive: true });
  },
  async rename(from, to) {
    await rename(from, to);
  },
  async stat(path) {
    try {
      await stat(path);
    } catch (err) {
      rethrow(path, err);
    }
  },
  isNotExist(err) {
    return err instanceof LocalNotExistError || isEnoent(err);
  },
};

// Key-store PEM reader (os.Open + io.ReadAll). Errors carry Go's os
// error text; the phase marker selects Go's open vs read message.
export async function nodeReadFile(path: string): Promise<Uint8Array> {
  let handle;
  try {
    handle = await fsOpen(path, "r");
  } catch (err) {
    const wrapped = new PortError(
      isEnoent(err)
        ? `open ${path}: no such file or directory`
        : err instanceof Error
          ? err.message
          : String(err),
    ) as PortError & { phase?: string };
    wrapped.phase = "open";
    throw wrapped;
  }
  try {
    return await handle.readFile();
  } catch (err) {
    const wrapped = new PortError(
      err instanceof Error ? err.message : String(err),
    ) as PortError & { phase?: string };
    wrapped.phase = "read";
    throw wrapped;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// Text/bytes reader for provider credential files (AWS/GCP ADC):
// null for a missing file, per the AwsTransportDeps contract.
export async function nodeReadFileOrNull(
  path: string,
): Promise<Uint8Array | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

// Dashboard assets reader honoring the DashboardAssetsDeps seam
// contract: resolve the real path (symlinks included) and refuse
// anything escaping dashboardPath with null (404), never a
// distinguishable error.
export function nodeDashboardAssets(
  dashboardPath: string,
): DashboardAssetsDeps {
  return {
    dashboardPath,
    async readFile(path: string): Promise<Uint8Array | null> {
      try {
        const [realRoot, realPath] = await Promise.all([
          realpath(dashboardPath),
          realpath(path),
        ]);
        if (realPath !== realRoot && !realPath.startsWith(realRoot + sep)) {
          return null;
        }
        const info = await stat(realPath);
        if (!info.isFile()) return null;
        return await readFile(realPath);
      } catch {
        return null;
      }
    },
  };
}
