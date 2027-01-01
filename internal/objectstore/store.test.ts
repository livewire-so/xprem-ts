// Port of internal/objectstore/store_test.go (local store over a
// real filesystem through the LocalFileSystem seam), plus Azure/GCS
// store semantics over fake seam clients and SAS / signed-URL golden
// vectors produced with the pinned Go SDKs (azblob v1.8.0,
// cloud.google.com/go/storage v1.41.0).
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open as fsOpen,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../config/config.ts";
import { FakeClock } from "../types/clock.ts";
import { PortError, errorsIs } from "../types/errors.ts";
import {
  AzureResponseError,
  AzureStore,
  signBlobSas,
  type AzureClient,
  type AzureListPage,
} from "./azure.ts";
import {
  GcsStore,
  errObjectNotExist,
  signedUrl,
  type GcsClient,
  type GcsListPage,
  type GcsWriter,
} from "./gcs.ts";
import {
  LocalNotExistError,
  type LocalDirEntry,
  type LocalFileHandle,
  type LocalFileStat,
  type LocalFileSystem,
} from "./local.ts";
import { withPrefix } from "./prefixed.ts";
import { resetS3ConfigForTest } from "./s3.ts";
import {
  initObjectStore,
  locationKind,
  modeAzure,
  modeGcs,
  modeLocal,
  modeS3,
  open,
  openDedicated,
  openFeatureStore,
  resetObjectStoreForTest,
  resolveMode,
  updatesLocation,
  validateKey,
  type Store,
} from "./store.ts";

const ctx = new AbortController().signal;

// A real-filesystem LocalFileSystem: the platform client shape,
// exercised here so local semantics are judged against an actual
// directory tree, not a mock.
let tempCounter = 0;
class NodeLocalFileSystem implements LocalFileSystem {
  private notExist(path: string): LocalNotExistError {
    return new LocalNotExistError(`open ${path}: no such file or directory`);
  }

  private rethrow(path: string, err: unknown): never {
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      throw this.notExist(path);
    }
    throw err;
  }

  async stat(path: string): Promise<LocalFileStat> {
    // os.Stat: follows symlinks.
    try {
      const info = await stat(path);
      return {
        isDir: info.isDirectory(),
        modTimeNs: BigInt(Math.round(info.mtimeMs)) * 1_000_000n,
      };
    } catch (err) {
      this.rethrow(path, err);
    }
  }

  async lstat(path: string): Promise<LocalFileStat> {
    // os.Lstat: the link itself, for the WalkDir listing.
    try {
      const info = await lstat(path);
      return {
        isDir: info.isDirectory(),
        modTimeNs: BigInt(Math.round(info.mtimeMs)) * 1_000_000n,
      };
    } catch (err) {
      this.rethrow(path, err);
    }
  }

  async openRead(path: string): Promise<{
    stream: ReadableStream<Uint8Array>;
    modTimeNs: bigint;
    close(): Promise<void>;
  }> {
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      this.rethrow(path, err);
    }
    const stream = Readable.toWeb(
      createReadStream(path),
    ) as ReadableStream<Uint8Array>;
    return {
      stream,
      modTimeNs: BigInt(Math.round(info.mtimeMs)) * 1_000_000n,
      close: async () => {
        await stream.cancel().catch(() => undefined);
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
        if ((err as { code?: string }).code !== "EEXIST") {
          throw err;
        }
      }
    }
  }

  async remove(path: string): Promise<void> {
    // os.Remove: unlinks a file, removes an empty directory.
    try {
      await rm(path, { recursive: false });
    } catch (err) {
      if ((err as { code?: string }).code === "ERR_FS_EISDIR") {
        await rmdir(path);
        return;
      }
      this.rethrow(path, err);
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
      // os.ReadDir order: bytewise over UTF-8 filenames.
      return entries
        .map((entry) => ({ name: entry.name, isDir: entry.isDirectory() }))
        .sort((a, b) =>
          Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")),
        );
    } catch (err) {
      this.rethrow(path, err);
    }
  }
}

const env = new Map<string, string>();
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "");
  resetObjectStoreForTest();
  resetS3ConfigForTest();
  initObjectStore({ localFs: new NodeLocalFileSystem() });
}

function bodyOf(content: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(content));
      controller.close();
    },
  });
}

async function put(store: Store, key: string, content: string): Promise<void> {
  await store.put(ctx, key, bodyOf(content));
}

async function read(store: Store, key: string): Promise<string> {
  const file = await store.get(ctx, key);
  assert.notEqual(file, null, key);
  const opened = file as NonNullable<typeof file>;
  try {
    return await new Response(opened.reader).text();
  } finally {
    await opened.close();
  }
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "objectstore-test-"));
}

test("openDedicated refuses the updates location", async () => {
  const dir = await tempDir();
  setupEnv({
    STORAGE_MODE: "local",
    LOCAL_BUCKET_BASE_PATH: dir,
    LOCAL_ARCHIVE_DIR: dir,
  });
  assert.throws(
    () => openDedicated(new Map([[modeLocal, "LOCAL_ARCHIVE_DIR"]])),
    /dedicated directory/,
  );

  setupEnv({
    STORAGE_MODE: "s3",
    S3_BUCKET_NAME: "updates",
    S3_ARCHIVE_BUCKET: "updates",
  });
  assert.throws(
    () => openDedicated(new Map([[modeS3, "S3_ARCHIVE_BUCKET"]])),
    /dedicated bucket/,
  );
});

test("openDedicated requires a location", () => {
  setupEnv({ STORAGE_MODE: "s3", S3_ARCHIVE_BUCKET: "" });
  assert.throws(
    () => openDedicated(new Map([[modeS3, "S3_ARCHIVE_BUCKET"]])),
    /S3_ARCHIVE_BUCKET is not set/,
  );
});

test("openFeatureStore reports sharing when allowed", async () => {
  const dir = await tempDir();
  setupEnv({
    STORAGE_MODE: "local",
    LOCAL_BUCKET_BASE_PATH: dir,
    LOCAL_SOURCEMAPS_BASE_PATH: dir,
  });
  const [store, shares] = openFeatureStore(
    new Map([[modeLocal, "LOCAL_SOURCEMAPS_BASE_PATH"]]),
    true,
  );
  assert.equal(shares, true);
  await put(store, "app/map", "{}");
  assert.equal(await readFile(join(dir, "app", "map"), "utf8"), "{}");
});

test("local store roundtrip", async () => {
  setupEnv();
  const store = open(modeLocal, await tempDir());
  await put(store, "2026/07/22/1-5.ndjson", '{"stream":"audit"}\n');
  assert.equal(await store.exists(ctx, "2026/07/22/1-5.ndjson"), true);
  assert.equal(
    await read(store, "2026/07/22/1-5.ndjson"),
    '{"stream":"audit"}\n',
  );
  assert.equal(await store.get(ctx, "2026/07/22/missing.ndjson"), null);
  assert.equal(await store.exists(ctx, "2026/07/22/missing.ndjson"), false);
});

test("local store refuses escaping keys", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  await assert.rejects(
    store.put(ctx, "../escape.ndjson", bodyOf("x")),
    /invalid object key/,
  );
  await assert.rejects(stat(join(dirname(dir), "escape.ndjson")), /ENOENT/);
  for (const key of ["", "/abs", "a\\b", "a/../b", ".."]) {
    assert.throws(() => validateKey(key), PortError, key);
  }
  validateKey("a/b/c.js");
  validateKey(".uploads/a.js");
});

test("local store lists and deletes like an object store", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  await put(store, "app/main/1/100/.check", "");
  await put(store, "app/main/1/100/assets/a.png", "a");
  await put(store, "app/main/1/200/.check", "");
  await put(store, "app/cas/blob", "b");

  assert.deepEqual(
    [...((await store.list(ctx, "app/main/1/100/")) ?? [])].sort(),
    ["app/main/1/100/.check", "app/main/1/100/assets/a.png"],
  );
  assert.deepEqual(
    [...((await store.listPrefixes(ctx, "app/")) ?? [])].sort(),
    ["cas", "main"],
  );
  assert.equal(await store.listPrefixes(ctx, "app/missing/"), null);
  assert.equal(await store.list(ctx, "app/missing/"), null);

  await store.copy(ctx, "app/cas/blob", "app/main/1/200/blob");
  assert.equal(await read(store, "app/main/1/200/blob"), "b");
  await assert.rejects(store.copy(ctx, "app/cas/absent", "app/elsewhere"));

  await store.delete(ctx, "app/main/1/100/assets/a.png");
  await assert.rejects(
    stat(join(dir, "app", "main", "1", "100", "assets")),
    /ENOENT/,
  );
  assert.equal(
    await readFile(join(dir, "app", "main", "1", "100", ".check"), "utf8"),
    "",
  );

  await store.deletePrefix(ctx, "app/main/1/200/");
  assert.deepEqual(await store.listPrefixes(ctx, "app/main/1/"), ["100"]);
});

test("staged upload promotes to the CAS key only after verification", async () => {
  setupEnv();
  const store = open(modeLocal, await tempDir());
  const staged = "app/main/1/100/.uploads/bundle.js";
  const cas = "app/cas/abc123";
  await put(store, staged, "bundle-bytes");
  // Hash-verify reads the staged object back; the CAS key must not
  // exist before promotion.
  assert.equal(await read(store, staged), "bundle-bytes");
  assert.equal(await store.exists(ctx, cas), false);
  await store.copy(ctx, staged, cas);
  await store.delete(ctx, staged);
  assert.equal(await read(store, cas), "bundle-bytes");
  assert.equal(await store.exists(ctx, staged), false);
});

test("interrupted local put leaves nothing at the key", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  const failing = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial"));
      controller.error(new PortError("upload interrupted"));
    },
  });
  await assert.rejects(store.put(ctx, "app/bundle.js", failing), /interrupted/);
  assert.equal(await store.exists(ctx, "app/bundle.js"), false);
  // No temp file is left behind in the target directory.
  assert.deepEqual(await readdir(join(dir, "app")), []);
});

test("withPrefix keeps keys relative", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = withPrefix(open(modeLocal, dir), "tenant/");
  await put(store, "app/cas/blob", "b");
  assert.equal(
    await readFile(join(dir, "tenant", "app", "cas", "blob"), "utf8"),
    "b",
  );
  assert.deepEqual(await store.list(ctx, "app/"), ["app/cas/blob"]);
  assert.deepEqual(await store.listPrefixes(ctx, "app/"), ["cas"]);
  const inner = open(modeLocal, dir);
  assert.equal(withPrefix(inner, ""), inner);
});

test("deletePrefix refuses the whole store", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  await put(store, "tenant/app/cas/blob", "b");
  await assert.rejects(store.deletePrefix(ctx, ""), /refusing/);
  await assert.rejects(store.deletePrefix(ctx, "/"), /refusing/);
  await assert.rejects(
    withPrefix(store, "tenant/").deletePrefix(ctx, ""),
    /refusing/,
  );
  assert.equal(
    await readFile(join(dir, "tenant", "app", "cas", "blob"), "utf8"),
    "b",
  );
});

test("local file permissions: dedicated private, updates readable", async () => {
  const archiveDir = join(await tempDir(), "archive");
  setupEnv({
    STORAGE_MODE: "local",
    LOCAL_BUCKET_BASE_PATH: await tempDir(),
    LOCAL_ARCHIVE_DIR: archiveDir,
  });
  const archive = openDedicated(new Map([[modeLocal, "LOCAL_ARCHIVE_DIR"]]));
  await put(archive, "2026/07/22/1-5.ndjson", "{}");
  for (const dir of [archiveDir, join(archiveDir, "2026", "07", "22")]) {
    assert.equal((await stat(dir)).mode & 0o777, 0o700, dir);
  }
  assert.equal(
    (await stat(join(archiveDir, "2026", "07", "22", "1-5.ndjson"))).mode &
      0o777,
    0o600,
  );

  const updatesDir = await tempDir();
  await put(open(modeLocal, updatesDir), "app/main/1/100/metadata.json", "{}");
  assert.equal(
    (await stat(join(updatesDir, "app", "main", "1", "100", "metadata.json")))
      .mode & 0o777,
    0o644,
  );
});

test("local presignPut refuses; unknown mode throws; mode helpers", async () => {
  setupEnv({ STORAGE_MODE: "gcs", GCS_BUCKET_NAME: "b" });
  assert.equal(resolveMode(), modeGcs);
  assert.equal(updatesLocation(modeGcs), "b");
  assert.equal(locationKind(modeS3), "bucket");
  assert.equal(locationKind(modeAzure), "container");
  assert.equal(locationKind(modeLocal), "directory");
  assert.throws(() => open("bogus", "x"), /objectstore: unknown mode "bogus"/);
  await assert.rejects(
    open(modeLocal, await tempDir()).presignPut(ctx, "k"),
    /uploads go through the server's upload route/,
  );
  setupEnv({ STORAGE_MODE: "nonsense" });
  assert.equal(resolveMode(), modeLocal);
});

// --- Azure ---

function fakeAzureClient(overrides: Partial<AzureClient>): AzureClient {
  const missing = async (): Promise<never> => {
    throw new PortError("not implemented in fake");
  };
  return {
    getProperties: missing,
    downloadStream: missing,
    uploadStream: missing,
    deleteBlob: missing,
    startCopyFromUrl: missing,
    listBlobsFlat: missing,
    listBlobsHierarchy: missing,
    ...overrides,
  };
}

const azureEnv = {
  STORAGE_MODE: "azure",
  AZURE_BLOB_CONTAINER_NAME: "updates",
  AZURE_STORAGE_ACCOUNT_NAME: "devstoreaccount1",
  AZURE_STORAGE_ACCOUNT_KEY:
    "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
};
const fixedNs = BigInt(Date.UTC(2026, 11, 31, 12, 0, 0)) * 1_000_000n;

test("azure SAS golden vectors (read and create+write)", () => {
  setupEnv(azureEnv);
  initObjectStore({
    localFs: new NodeLocalFileSystem(),
    clock: new FakeClock({ wallNs: fixedNs }),
  });
  assert.equal(
    signBlobSas("updates", "prefix/app-1/cas/hash", { read: true }, 15n * 60n * 1_000_000_000n),
    "https://devstoreaccount1.blob.core.windows.net/updates/prefix/app-1/cas/hash?se=2026-12-31T12%3A15%3A00Z&sig=BGr3%2FWm%2B%2B33lF44kPSN3JHQQCmbNA8MdfUBBiVMXwcc%3D&sp=r&spr=https&sr=b&st=2026-12-31T11%3A55%3A00Z&sv=2026-06-06",
  );
  assert.equal(
    signBlobSas("updates", "a b/c+d/é.js", { create: true, write: true }, 15n * 60n * 1_000_000_000n),
    "https://devstoreaccount1.blob.core.windows.net/updates/a%20b/c+d/%C3%A9.js?se=2026-12-31T12%3A15%3A00Z&sig=6xqgjPI%2BbIAQ5lBV9Q4FL9G5RYv%2BLKCn6Df1cqMQb0s%3D&sp=cw&spr=https&sr=b&st=2026-12-31T11%3A55%3A00Z&sv=2026-06-06",
  );
});

test("azure exists hides an unfinished copy; get/delete tolerate BlobNotFound", async () => {
  setupEnv(azureEnv);
  const notFound = new AzureResponseError("BlobNotFound", "BlobNotFound");
  initObjectStore({
    azureClient: fakeAzureClient({
      getProperties: async (_ctx, _container, key) => {
        if (key === "pending") return { copyStatus: "pending" };
        if (key === "done") return { copyStatus: "success" };
        if (key === "plain") return { copyStatus: null };
        throw notFound;
      },
      downloadStream: async () => {
        throw notFound;
      },
      deleteBlob: async () => {
        throw notFound;
      },
    }),
  });
  const store = new AzureStore({ container: "updates" });
  assert.equal(await store.exists(ctx, "pending"), false);
  assert.equal(await store.exists(ctx, "done"), true);
  assert.equal(await store.exists(ctx, "plain"), true);
  assert.equal(await store.exists(ctx, "missing"), false);
  assert.equal(await store.get(ctx, "missing"), null);
  await store.delete(ctx, "missing");
});

test("azure copy polls until success and signs the source", async () => {
  setupEnv(azureEnv);
  const statuses: (string | null)[] = ["pending", null, "success"];
  let sourceUrl = "";
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    sleep: async () => undefined,
    azureClient: fakeAzureClient({
      startCopyFromUrl: async (_ctx, _container, _key, url) => {
        sourceUrl = url;
        return { copyStatus: "pending" };
      },
      getProperties: async () => ({ copyStatus: statuses.shift() ?? "success" }),
    }),
  });
  await new AzureStore({ container: "updates" }).copy(ctx, "app/cas/a", "app/cas/b");
  assert.ok(sourceUrl.startsWith("https://devstoreaccount1.blob.core.windows.net/updates/app/cas/a?"));
  assert.ok(sourceUrl.includes("sp=r"));
});

test("azure copy failure status and abort surface", async () => {
  setupEnv(azureEnv);
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    sleep: async () => undefined,
    azureClient: fakeAzureClient({
      startCopyFromUrl: async () => ({ copyStatus: "failed" }),
    }),
  });
  await assert.rejects(
    new AzureStore({ container: "updates" }).copy(ctx, "a", "b"),
    /copy a -> b finished with status failed/,
  );

  const controller = new AbortController();
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    azureClient: fakeAzureClient({
      startCopyFromUrl: async () => ({ copyStatus: "pending" }),
      getProperties: async () => ({ copyStatus: "pending" }),
    }),
  });
  const copyPromise = new AzureStore({ container: "updates" }).copy(
    controller.signal,
    "a",
    "b",
  );
  controller.abort();
  await assert.rejects(copyPromise, /context canceled/);
});

test("azure presignPut carries the BlockBlob header; list paginates", async () => {
  setupEnv(azureEnv);
  const pages: AzureListPage[] = [
    { names: ["app/a", null], nextMarker: "m1" },
    { names: ["app/b"], nextMarker: null },
  ];
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    azureClient: fakeAzureClient({
      listBlobsFlat: async () => pages.shift() as AzureListPage,
      listBlobsHierarchy: async () => ({
        names: ["app/main/", "app/cas/"],
        nextMarker: null,
      }),
    }),
  });
  const store = new AzureStore({ container: "updates" });
  const req = await store.presignPut(ctx, "app/cas/hash");
  assert.equal(req.method, "PUT");
  assert.equal(req.headers?.get("x-ms-blob-type"), "BlockBlob");
  assert.ok(req.url.includes("sp=cw"));
  assert.deepEqual(await store.list(ctx, "app/"), ["app/a", "app/b"]);
  assert.deepEqual(await store.listPrefixes(ctx, "app/"), ["main", "cas"]);
});

// --- GCS ---

function fakeGcsClient(overrides: Partial<GcsClient>): GcsClient {
  const missing = async (): Promise<never> => {
    throw new PortError("not implemented in fake");
  };
  return {
    attrs: missing,
    newReader: missing,
    newWriter: () => {
      throw new PortError("not implemented in fake");
    },
    deleteObject: missing,
    copyObject: missing,
    listObjects: missing,
    ...overrides,
  };
}

test("gcs exists/get treat ErrObjectNotExist as absence; attrs error discarded", async () => {
  setupEnv();
  initObjectStore({
    gcsClient: fakeGcsClient({
      attrs: async () => {
        throw errObjectNotExist;
      },
      newReader: async () => {
        throw errObjectNotExist;
      },
    }),
  });
  const store = new GcsStore({ bucket: "b" });
  assert.equal(await store.exists(ctx, "k"), false);
  assert.equal(await store.get(ctx, "k"), null);

  initObjectStore({
    gcsClient: fakeGcsClient({
      newReader: async () => bodyOf("data"),
      attrs: async () => {
        throw new PortError("attrs unavailable");
      },
    }),
  });
  const file = await store.get(ctx, "k");
  assert.notEqual(file, null);
  assert.equal(await new Response(file?.reader).text(), "data");
  // Zero time, as Go leaves it when Attrs fails.
  assert.equal(file?.createdAt, -62135596800000000000n);
});

test("gcs put aborts the writer on copy error and rethrows it", async () => {
  setupEnv();
  let closed = false;
  let aborted = false;
  const writer: GcsWriter = {
    write: async () => undefined,
    close: async () => {
      closed = true;
    },
    abort: async () => {
      aborted = true;
    },
  };
  initObjectStore({
    gcsClient: fakeGcsClient({ newWriter: () => writer }),
  });
  const failing = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new PortError("source broke"));
    },
  });
  await assert.rejects(new GcsStore({ bucket: "b" }).put(ctx, "k", failing), /source broke/);
  // Abort, never close: closing would commit the partial object.
  assert.equal(aborted, true);
  assert.equal(closed, false);
});

test("gcs deletePrefix bounds concurrency and first error cancels siblings", async () => {
  setupEnv();
  let running = 0;
  let maxRunning = 0;
  const seenSignals: AbortSignal[] = [];
  initObjectStore({
    concurrencyLimit: 2,
    gcsClient: fakeGcsClient({
      listObjects: async (): Promise<GcsListPage> => ({
        items: ["app/a", "app/b", "app/c", "app/d", "app/e"].map((name) => ({ name, prefix: "" })),
        nextPageToken: null,
      }),
      deleteObject: async (signal, _bucket, key) => {
        seenSignals.push(signal);
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        if (key === "app/b") {
          throw new PortError("delete app/b: refused");
        }
      },
    }),
  });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).deletePrefix(ctx, "app/"),
    /delete app\/b: delete app\/b: refused|refused/,
  );
  assert.ok(maxRunning <= 2, `maxRunning=${maxRunning}`);
  assert.ok(seenSignals.some((signal) => signal.aborted));
});

test("gcs signed URL golden vectors", async () => {
  setupEnv();
  const privateKey = await readFile(
    new URL("../../test/keys/private-key-cloudfront-test.pem", import.meta.url),
    "utf8",
  );
  // Go vector: X-Goog-Date 20261231T142641Z, X-Goog-Expires 207198.
  const clockNs = BigInt(Date.UTC(2026, 11, 31, 14, 26, 41)) * 1_000_000n;
  initObjectStore({
    clock: new FakeClock({ wallNs: clockNs }),
    gcsCredentials: {
      clientEmail: "svc@project.iam.gserviceaccount.com",
      privateKey,
    },
  });
  assert.equal(
    await signedUrl("test-bucket", "prefix/app-1/cas/hash", "GET", "", 207198n * 1_000_000_000n),
    "https://storage.googleapis.com/test-bucket/prefix/app-1/cas/hash?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=svc%40project.iam.gserviceaccount.com%2F20261231%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20261231T142641Z&X-Goog-Expires=207198&X-Goog-Signature=2ffe5225aa1778c7ca384ddbc3de054d7a27306a86c7000bd3cee2e865b3a54bd63107416165507ec6aed1d0cd89f3442d4658a1f9d0179fcb2605b8736a75975675c05d938cf39b4c0ef37681c2acc27d60b1482b45bd1e8b871c37db7e09836eda05cbe481eae491de45b20100e37e000381353aa3e13508efb943b0f6326fc3385d5b1802f19fb907b372d298eb26378fcd0a272511c6ef664caf0f94e59e5b1d474600230da74ab552f6afd5ad555dd9e8566fa31f7e66bab2568668fa1823fd86554648190dd6427777261645b16be3e828cd7ef9c3c7f5d06e111cf3c8931a4ee516cbb3051fa7068c7d73e6338b9f7128575b59da6c1131f58174fb91&X-Goog-SignedHeaders=host",
  );
  assert.equal(
    await signedUrl("test-bucket", "x/y.js", "PUT", "application/json", 207198n * 1_000_000_000n),
    "https://storage.googleapis.com/test-bucket/x/y.js?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=svc%40project.iam.gserviceaccount.com%2F20261231%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20261231T142641Z&X-Goog-Expires=207198&X-Goog-Signature=497ec9c801a9cc3ffac262977a533f9adc6dbaf8fad19bbdba4f5fc83ce4eafb399165a340b4e1b677ec915716bec5c9ee5225e4f074e9f42c7814cce409693d2072986256b6173db8371265d732f7f010687677758185ee73df9c00a292512df98cd4f9b683b0d9ed81ff6bbbdc766448bfcc91e41c502ed9d95f9a91a81f34138400c14dc119899bb8f6797ab38373098dead633bc06bb25f6d8c77b1649b00d0af1bdf38684f824c79b65e5b4aa489c4475457214d8540c01b692ae9713d4eca2131eac054d334c933e0b748a3d5f27d60bde90906254d04b8aef17406f1d5126f74f1d574e6fd3c87dbc8eb981dc60f282ad35f20aafddf0b3cb3e5af833&X-Goog-SignedHeaders=content-type%3Bhost",
  );
});

test("gcs presignPut wraps credential failures; sentinel identity", async () => {
  setupEnv({ GOOGLE_APPLICATION_CREDENTIALS_B64: "" });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).presignPut(ctx, "k"),
    /error generating signed URL: GOOGLE_APPLICATION_CREDENTIALS_B64 not set/,
  );
  assert.ok(errorsIs(errObjectNotExist, errObjectNotExist));
  // A chmod/writeFile smoke check that the seam helpers are real FS.
  const dir = await tempDir();
  await writeFile(join(dir, "x"), "y");
  await chmod(join(dir, "x"), 0o600);
});

test("openDedicated clean-compares relative locations without a cwd seam", () => {
  for (const archive of ["./data", "data/", "data/../data", "data"]) {
    setupEnv({
      STORAGE_MODE: "local",
      LOCAL_BUCKET_BASE_PATH: "data",
      LOCAL_ARCHIVE_DIR: archive,
    });
    assert.throws(
      () => openDedicated(new Map([[modeLocal, "LOCAL_ARCHIVE_DIR"]])),
      /dedicated directory/,
      archive,
    );
  }
});

test("deletePrefix refuses root-spelling prefixes on every store", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  await put(store, "tenant/app/cas/blob", "b");
  // Every spelling filepathClean maps to "." or "/": the guard
  // judges the cleaned prefix, not a fixed string list.
  const rootSpellings = [
    "",
    "/",
    ".",
    "./",
    ".//",
    "./.",
    "././",
    "//",
    "/.",
    "/./",
    "a/..",
    "a/../",
    "./a/..",
  ];
  for (const prefix of rootSpellings) {
    await assert.rejects(
      store.deletePrefix(ctx, prefix),
      /refusing to delete every object/,
      prefix,
    );
    await assert.rejects(
      withPrefix(store, "tenant/").deletePrefix(ctx, prefix),
      /refusing to delete every object/,
      `prefixed ${prefix}`,
    );
    // The guard runs before any seam/client call, so the cloud
    // drivers refuse unwired rather than listing the whole bucket.
    await assert.rejects(
      new AzureStore({ container: "updates" }).deletePrefix(ctx, prefix),
      /refusing to delete every object/,
      `azure ${prefix}`,
    );
    await assert.rejects(
      new GcsStore({ bucket: "b" }).deletePrefix(ctx, prefix),
      /refusing to delete every object/,
      `gcs ${prefix}`,
    );
  }
  assert.equal(await readFile(join(dir, "tenant", "app", "cas", "blob"), "utf8"), "b");
});

test("azure SAS fail-closed validation and container SAS shape", () => {
  setupEnv(azureEnv);
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  const expiry = 15n * 60n * 1_000_000_000n;
  assert.throws(
    () => signBlobSas("updates", "app/cas/hash", {}, expiry),
    /error signing SAS: permissions are required/,
  );
  const container = signBlobSas("updates", "", { read: true, list: true }, expiry);
  assert.ok(container.startsWith("https://devstoreaccount1.blob.core.windows.net/updates?"), container);
  assert.ok(container.includes("sr=c"), container);
  assert.ok(container.includes("sp=rl"), container);
  assert.throws(
    () => signBlobSas("updates", "", { read: true, permanentDelete: true }, expiry),
    /permanentDelete permission is not valid for a container SAS/,
  );
  const blob = signBlobSas("updates", "app/cas/hash", { read: true, permanentDelete: true }, expiry);
  assert.ok(blob.includes("sr=b"), blob);
  assert.ok(blob.includes("sp=ry"), blob);

  // The full container permission set (every field except
  // permanentDelete) signs; unknown fields and non-boolean values
  // are refused instead of silently dropped, on either resource.
  const fullContainer = signBlobSas(
    "updates",
    "",
    {
      read: true,
      add: true,
      create: true,
      write: true,
      delete: true,
      deletePreviousVersion: true,
      list: true,
      tag: true,
      move: true,
      execute: true,
      ownership: true,
      permissions: true,
      setImmutabilityPolicy: true,
    },
    expiry,
  );
  assert.ok(fullContainer.includes("sp=racwdxltmeopi"), fullContainer);
  assert.throws(
    () => signBlobSas("updates", "", { read: true, bogus: true } as never, expiry),
    /unknown permission "bogus"/,
  );
  assert.throws(
    () => signBlobSas("updates", "app/cas/hash", { read: "yes" } as never, expiry),
    /permission "read" must be a boolean/,
  );

  // Expiry must be positive and within seven days; the boundary
  // itself signs.
  for (const badExpiry of [-1n, 0n, 604_800n * 1_000_000_000n + 1n]) {
    assert.throws(
      () => signBlobSas("updates", "app/cas/hash", { read: true }, badExpiry),
      /expiry must be positive and within seven days/,
      String(badExpiry),
    );
  }
  const boundary = signBlobSas(
    "updates",
    "app/cas/hash",
    { read: true },
    604_800n * 1_000_000_000n,
  );
  assert.ok(boundary.includes("se=2027-01-07T12%3A00%3A00Z"), boundary);

  setupEnv({ ...azureEnv, AZURE_STORAGE_ACCOUNT_KEY: "not!base64" });
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  assert.throws(
    () => signBlobSas("updates", "app/cas/hash", { read: true }, expiry),
    /^PortError: decode account key: /,
  );
});

test("azure and gcs list pagination guards repeated and empty tokens", async () => {
  setupEnv(azureEnv);
  initObjectStore({
    azureClient: fakeAzureClient({
      listBlobsFlat: async () => ({ names: ["app/a"], nextMarker: "m1" }),
    }),
  });
  await assert.rejects(
    new AzureStore({ container: "updates" }).list(ctx, "app/"),
    /list blobs: pagination token repeated/,
  );
  initObjectStore({
    azureClient: fakeAzureClient({
      listBlobsFlat: async () => ({ names: ["app/a"], nextMarker: "" }),
    }),
  });
  assert.deepEqual(await new AzureStore({ container: "updates" }).list(ctx, "app/"), ["app/a"]);

  setupEnv();
  initObjectStore({
    gcsClient: fakeGcsClient({
      listObjects: async (): Promise<GcsListPage> => ({
        items: [{ name: "app/a", prefix: "" }],
        nextPageToken: "t1",
      }),
    }),
  });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).list(ctx, "app/"),
    /list objects: pagination token repeated/,
  );
  initObjectStore({
    gcsClient: fakeGcsClient({
      listObjects: async (): Promise<GcsListPage> => ({
        items: [{ name: "app/a", prefix: "" }],
        nextPageToken: "",
      }),
    }),
  });
  assert.deepEqual(await new GcsStore({ bucket: "b" }).list(ctx, "app/"), ["app/a"]);
});

test("gcs deletePrefix NaN concurrency limit stays bounded; null throw surfaces", async () => {
  setupEnv();
  let running = 0;
  let maxRunning = 0;
  const signals: AbortSignal[] = [];
  initObjectStore({
    concurrencyLimit: Number.NaN,
    gcsClient: fakeGcsClient({
      listObjects: async (): Promise<GcsListPage> => ({
        items: Array.from({ length: 20 }, (_, i) => ({ name: `app/k${i}`, prefix: "" })),
        nextPageToken: null,
      }),
      deleteObject: async (signal, _bucket, key) => {
        signals.push(signal);
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running--;
        if (key === "app/k0") {
          // A seam violating its contract by throwing a non-error.
          throw null;
        }
      },
    }),
  });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).deletePrefix(ctx, "app/"),
    /delete failed with a null error/,
  );
  assert.ok(maxRunning <= 8, `maxRunning=${maxRunning}`);
  assert.ok(signals.some((signal) => signal.aborted));
});

test("gcs signedUrl empty key, bucket validation, expiry boundary, whitespace folding", async () => {
  setupEnv();
  const privateKey = await readFile(
    new URL("../../test/keys/private-key-cloudfront-test.pem", import.meta.url),
    "utf8",
  );
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    gcsCredentials: { clientEmail: "svc@project.iam.gserviceaccount.com", privateKey },
  });
  const emptyKey = await signedUrl("test-bucket", "", "GET", "", 900n * 1_000_000_000n);
  assert.ok(emptyKey.startsWith("https://storage.googleapis.com/test-bucket?"), emptyKey);
  await assert.rejects(signedUrl("", "k", "GET", "", 900n), /storage: bucket must be non-empty/);
  await assert.rejects(signedUrl("a/b", "k", "GET", "", 900n), /storage: bucket must not contain '\/'/);
  await assert.rejects(signedUrl(".", "k", "GET", "", 900n), /storage: bucket name "\." is not valid/);
  await assert.rejects(signedUrl("..", "k", "GET", "", 900n), /storage: bucket name "\.\." is not valid/);

  const boundary = await signedUrl("test-bucket", "k", "GET", "", 604801n * 1_000_000_000n);
  assert.ok(boundary.includes("X-Goog-Expires=604801"), boundary);
  await assert.rejects(
    signedUrl("test-bucket", "k", "GET", "", 604801n * 1_000_000_000n + 1n),
    /storage: expires must be within seven days from now/,
  );
  for (const badExpiry of [-1n, 0n, -604801n * 1_000_000_000n]) {
    await assert.rejects(
      signedUrl("test-bucket", "k", "GET", "", badExpiry),
      /storage: expires must be in the future/,
      String(badExpiry),
    );
  }

  const folded = await signedUrl(
    "test-bucket",
    "k",
    "PUT",
    "application/json; \t charset=utf-8",
    900n * 1_000_000_000n,
  );
  const canonical = await signedUrl(
    "test-bucket",
    "k",
    "PUT",
    "application/json; charset=utf-8",
    900n * 1_000_000_000n,
  );
  assert.equal(folded, canonical);
});

test("gcs credentials empty injected email and JSON type errors fail closed", async () => {
  setupEnv();
  initObjectStore({
    clock: new FakeClock({ wallNs: fixedNs }),
    gcsCredentials: { clientEmail: "", privateKey: "key" },
  });
  await assert.rejects(
    signedUrl("test-bucket", "k", "GET", "", 900n),
    /credentials missing client_email or private_key/,
  );

  const badJson = Buffer.from(
    JSON.stringify({ client_email: 123, private_key: "key" }),
    "utf8",
  ).toString("base64");
  setupEnv({ GOOGLE_APPLICATION_CREDENTIALS_B64: badJson });
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  await assert.rejects(
    signedUrl("test-bucket", "k", "GET", "", 900n),
    /parse GOOGLE_APPLICATION_CREDENTIALS: json: cannot unmarshal number into Go struct field googleCreds\.client_email of type string/,
  );
});

test("local exists follows symlinks while list does not descend into them", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  await put(store, "real/blob", "b");
  await symlink(join(dir, "real", "blob"), join(dir, "link-file"));
  await symlink(join(dir, "real"), join(dir, "link-dir"));
  await symlink(join(dir, "missing-target"), join(dir, "dangling"));
  assert.equal(await store.exists(ctx, "link-file"), true);
  assert.equal(await store.exists(ctx, "link-dir"), true);
  assert.equal(await store.exists(ctx, "dangling"), false);
  assert.deepEqual(await store.list(ctx, ""), ["dangling", "link-dir", "link-file", "real/blob"]);
});

test("local key validation precedes the filesystem seam; put failure cancels body", async () => {
  setupEnv();
  initObjectStore({});
  const store = open(modeLocal, await tempDir());
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x"));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(store.put(ctx, "../escape", body), /invalid object key/);
  assert.equal(cancelled, true);
  await assert.rejects(store.exists(ctx, "../escape"), /invalid object key/);
  await assert.rejects(store.list(ctx, "../escape"), /invalid object key/);
});

test("local list orders names bytewise, not by UTF-16 code unit", async () => {
  setupEnv();
  const dir = await tempDir();
  const store = open(modeLocal, dir);
  for (const name of ["\u{10000}", "\uE000", "a", "Z"]) {
    await writeFile(join(dir, name), "x");
  }
  assert.deepEqual(await store.list(ctx, ""), ["Z", "a", "\uE000", "\u{10000}"]);
});

test("local copy failure cancels the source reader; BucketFile close is idempotent", async () => {
  setupEnv();
  const dir = await tempDir();
  let sourceCancelled = false;
  let sourceClosed = false;
  class CancellingFs extends NodeLocalFileSystem {
    override async openRead(path: string) {
      if (path.endsWith("source")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("data"));
          },
          cancel() {
            sourceCancelled = true;
          },
        });
        return {
          stream,
          modTimeNs: 0n,
          close: async () => {
            sourceClosed = true;
            await stream.cancel().catch(() => undefined);
          },
        };
      }
      return super.openRead(path);
    }
  }
  initObjectStore({ localFs: new CancellingFs() });
  const store = open(modeLocal, dir);
  await assert.rejects(store.copy(ctx, "source", "../escape"), /invalid object key/);
  assert.equal(sourceCancelled, true);
  assert.equal(sourceClosed, true);

  await put(store, "blob", "contents");
  const file = await store.get(ctx, "blob");
  assert.notEqual(file, null);
  await file?.close();
  await file?.close();
  assert.ok(file?.reader);
  const reader = file.reader.getReader();
  assert.equal((await reader.read())?.done, true);
});

test("BucketFile close absorbs locked-reader rejection, idempotently", async () => {
  setupEnv();
  // Cloud driver (default cancel path): a stream the caller locked
  // with getReader() rejects cancel — unread, after EOF, and after
  // an error alike. close() must resolve in every case, twice, and
  // must not cancel the lock holder's stream under it.
  const streams: ReadableStream<Uint8Array>[] = [];
  initObjectStore({
    gcsClient: fakeGcsClient({
      newReader: async () => streams.shift() as ReadableStream<Uint8Array>,
      attrs: async () => ({ updatedNs: 0n }),
    }),
  });
  const cloud = new GcsStore({ bucket: "b" });

  let unreadCancelled = false;
  streams.push(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data"));
      },
      cancel() {
        unreadCancelled = true;
      },
    }),
  );
  const unread = await cloud.get(ctx, "k");
  assert.notEqual(unread, null);
  assert.ok(unread?.reader);
  const unreadReader = unread.reader.getReader();
  await unread.close();
  await unread.close();
  assert.equal(unreadCancelled, false);
  await unreadReader.cancel();
  unreadReader.releaseLock();

  streams.push(bodyOf("data"));
  const eof = await cloud.get(ctx, "k");
  assert.ok(eof?.reader);
  const eofReader = eof.reader.getReader();
  assert.equal((await eofReader.read())?.done, false);
  assert.equal((await eofReader.read())?.done, true);
  await eof.close();
  await eof.close();
  eofReader.releaseLock();

  streams.push(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new PortError("body failed"));
      },
    }),
  );
  const errored = await cloud.get(ctx, "k");
  assert.ok(errored?.reader);
  const erroredReader = errored.reader.getReader();
  await assert.rejects(erroredReader.read(), /body failed/);
  await errored.close();
  await errored.close();
  erroredReader.releaseLock();

  // An unlocked stream whose cancel genuinely fails still surfaces
  // that error, with the same outcome on a repeated close().
  streams.push(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data"));
      },
      cancel() {
        throw new PortError("cancel failed");
      },
    }),
  );
  const failing = await cloud.get(ctx, "k");
  await assert.rejects(failing?.close() as Promise<void>, /cancel failed/);
  await assert.rejects(failing?.close() as Promise<void>, /cancel failed/);

  // Local driver: the seam descriptor close runs while locked, and
  // close() resolves idempotently unread and after EOF.
  setupEnv();
  const dir = await tempDir();
  const local = open(modeLocal, dir);
  await put(local, "blob", "contents");
  const locked = await local.get(ctx, "blob");
  assert.ok(locked?.reader);
  const lockedReader = locked.reader.getReader();
  await locked.close();
  await locked.close();
  await lockedReader.cancel().catch(() => undefined);
  lockedReader.releaseLock();

  const drained = await local.get(ctx, "blob");
  assert.ok(drained?.reader);
  const drainedReader = drained.reader.getReader();
  for (;;) {
    if ((await drainedReader.read())?.done) break;
  }
  await drained.close();
  await drained.close();
  drainedReader.releaseLock();
});

// --- stage11: GCS fail-closed paths (fake seam, no live cloud) ---

test("gcs exists/get/delete/copy/list surface non-absence errors, never absence", async () => {
  setupEnv();
  const boom = new PortError("gcs unavailable");
  initObjectStore({
    gcsClient: fakeGcsClient({
      attrs: async () => {
        throw boom;
      },
      newReader: async () => {
        throw boom;
      },
      deleteObject: async () => {
        throw boom;
      },
      copyObject: async () => {
        throw boom;
      },
      listObjects: async () => {
        throw boom;
      },
    }),
  });
  const store = new GcsStore({ bucket: "b" });
  await assert.rejects(store.exists(ctx, "k"), /Attrs error: gcs unavailable/);
  await assert.rejects(store.get(ctx, "k"), /GetObject error: gcs unavailable/);
  await assert.rejects(store.delete(ctx, "k"), /delete k: gcs unavailable/);
  await assert.rejects(store.copy(ctx, "a", "b"), /copy a -> b: gcs unavailable/);
  await assert.rejects(store.list(ctx, "app/"), /list objects: gcs unavailable/);
  await assert.rejects(
    store.listPrefixes(ctx, "app/"),
    /list prefixes: gcs unavailable/,
  );
});

test("gcs put: writer creation failure cancels the body and propagates", async () => {
  setupEnv();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  initObjectStore({
    gcsClient: fakeGcsClient({
      newWriter: () => {
        throw new PortError("writer refused");
      },
    }),
  });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).put(ctx, "k", body),
    /writer refused/,
  );
  assert.equal(cancelled, true);
});

test("gcs put: write failure aborts once, never closes, cleanup errors yield", async () => {
  setupEnv();
  let aborts = 0;
  let closed = false;
  const writer: GcsWriter = {
    write: async () => {
      throw new PortError("write broke");
    },
    close: async () => {
      closed = true;
    },
    abort: async () => {
      aborts++;
      throw new PortError("abort also broke");
    },
  };
  initObjectStore({ gcsClient: fakeGcsClient({ newWriter: () => writer }) });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).put(ctx, "k", bodyOf("data")),
    /write broke/,
  );
  assert.equal(aborts, 1);
  assert.equal(closed, false);
});

test("gcs put: close failure rejects, never reports a committed upload", async () => {
  setupEnv();
  const writer: GcsWriter = {
    write: async () => undefined,
    close: async () => {
      throw new PortError("commit unknown");
    },
    abort: async () => undefined,
  };
  initObjectStore({ gcsClient: fakeGcsClient({ newWriter: () => writer }) });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).put(ctx, "k", bodyOf("data")),
    /commit unknown/,
  );
});

test("gcs put: context abort cancels a stalled source and aborts the writer", async () => {
  setupEnv();
  let aborted = false;
  let closed = false;
  const writer: GcsWriter = {
    write: async () => undefined,
    close: async () => {
      closed = true;
    },
    abort: async () => {
      aborted = true;
    },
  };
  initObjectStore({ gcsClient: fakeGcsClient({ newWriter: () => writer }) });
  const stalled = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("chunk"));
      // Never enqueues or closes again: only cancellation ends it.
    },
  });
  const controller = new AbortController();
  const put = new GcsStore({ bucket: "b" }).put(
    controller.signal,
    "k",
    stalled,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(put);
  assert.equal(aborted, true);
  assert.equal(closed, false);
});

test("gcs deletePrefix: second page failure deletes nothing; out-of-prefix listing refused", async () => {
  setupEnv();
  let deletes = 0;
  let page = 0;
  initObjectStore({
    gcsClient: fakeGcsClient({
      listObjects: async (): Promise<GcsListPage> => {
        page++;
        if (page === 1) {
          return {
            items: [{ name: "app/a", prefix: "" }],
            nextPageToken: "next",
          };
        }
        throw new PortError("page two unavailable");
      },
      deleteObject: async () => {
        deletes++;
      },
    }),
  });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).deletePrefix(ctx, "app/"),
    /list objects: page two unavailable/,
  );
  assert.equal(deletes, 0);

  initObjectStore({
    gcsClient: fakeGcsClient({
      listObjects: async (): Promise<GcsListPage> => ({
        items: [
          { name: "app/a", prefix: "" },
          { name: "other/x", prefix: "" },
        ],
        nextPageToken: null,
      }),
      deleteObject: async () => {
        deletes++;
      },
    }),
  });
  await assert.rejects(
    new GcsStore({ bucket: "b" }).deletePrefix(ctx, "app/"),
    /deletePrefix: listed object outside the requested prefix/,
  );
  assert.equal(deletes, 0);
});

test("gcs empty bucket refuses every operation before touching the client", async () => {
  setupEnv();
  let touched = false;
  const touch = async (): Promise<never> => {
    touched = true;
    throw new PortError("client must not be reached");
  };
  initObjectStore({
    gcsClient: fakeGcsClient({
      attrs: touch,
      newReader: touch,
      deleteObject: touch,
      copyObject: touch,
      listObjects: touch,
      newWriter: () => {
        touched = true;
        throw new PortError("client must not be reached");
      },
    }),
  });
  const store = new GcsStore({ bucket: "" });
  await assert.rejects(store.exists(ctx, "k"), /bucket name not set/);
  await assert.rejects(store.get(ctx, "k"), /bucket name not set/);
  await assert.rejects(store.delete(ctx, "k"), /bucket name not set/);
  await assert.rejects(store.copy(ctx, "a", "b"), /bucket name not set/);
  await assert.rejects(store.list(ctx, "app/"), /bucket name not set/);
  await assert.rejects(store.presignPut(ctx, "k"), /bucket name not set/);
  await assert.rejects(
    store.put(ctx, "k", bodyOf("data")),
    /bucket name not set/,
  );
  assert.equal(touched, false);
});

test("gcs authorized_user credentials are refused for URL signing", async () => {
  const creds = Buffer.from(
    JSON.stringify({
      type: "authorized_user",
      client_email: "svc@project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
    }),
    "utf8",
  ).toString("base64");
  setupEnv({ GOOGLE_APPLICATION_CREDENTIALS_B64: creds });
  initObjectStore({ clock: new FakeClock({ wallNs: fixedNs }) });
  await assert.rejects(
    signedUrl("test-bucket", "k", "GET", "", 900n),
    /authorized_user credentials cannot sign GCS URLs/,
  );
});
