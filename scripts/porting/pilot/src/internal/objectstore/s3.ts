export class S3Store {
  private readonly bucket: string;
  private readonly dependencies: Dependencies;

  constructor(bucket: string, dependencies: Dependencies) {
    this.bucket = bucket;
    this.dependencies = dependencies;
  }

  private async client(): Promise<S3Client> {
    if (this.bucket === "") {
      throw new PortError("s3 store: bucket name not set");
    }
    return await this.dependencies.getS3Client();
  }

  async exists(ctx: Context, key: string): Promise<boolean> {
    const client = await this.client();
    try {
      await client.headObject(ctx, { bucket: this.bucket, key });
    } catch (err) {
      if (errorsAs(err, this.dependencies.notFound) || errorsAs(err, this.dependencies.noSuchKey)) {
        return false;
      }
      throw wrapError("HeadObject error", err);
    }
    return true;
  }

  async get(ctx: Context, key: string): Promise<BucketFile | null> {
    const client = await this.client();
    let resp: Awaited<ReturnType<S3Client["getObject"]>>;
    try {
      resp = await client.getObject(ctx, { bucket: this.bucket, key });
    } catch (err) {
      if (errorsAs(err, this.dependencies.noSuchKey)) {
        return null;
      }
      throw wrapError("GetObject error", err);
    }
    return { reader: resp.body, createdAt: { ...dereference(resp.lastModified) } };
  }

  async put(ctx: Context, key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const client = await this.client();
    try {
      await client.putObject(ctx, { bucket: this.bucket, key, body });
    } catch (err) {
      throw wrapError("PutObject error", err);
    }
  }

  async delete(ctx: Context, key: string): Promise<void> {
    const client = await this.client();
    try {
      await client.deleteObject(ctx, { bucket: this.bucket, key });
    } catch (err) {
      throw wrapError("DeleteObject error", err);
    }
  }

  async deletePrefix(ctx: Context, prefix: string): Promise<void> {
    this.dependencies.requirePrefix(prefix);
    const client = await this.client();
    const keys = await this.list(ctx, prefix);
    await S3Store.deleteS3Objects(ctx, client, this.bucket, keys);
  }

  private static async deleteS3Objects(ctx: Context, client: S3Client, bucket: string, keys: string[] | null): Promise<void> {
    const batchSize = 1000;
    const refused: DeleteError[] = [];
    const length = keys?.length ?? 0;
    for (let start = 0; keys !== null && start < length; start += batchSize) {
      const end = Math.min(start + batchSize, length);
      const objects = keys.slice(start, end).map((key) => ({ key }));
      let out: { errors?: readonly DeleteError[] | null };
      try {
        out = await client.deleteObjects(ctx, { bucket, delete: { objects, quiet: true } });
      } catch (err) {
        throw wrapError("DeleteObjects error", err);
      }
      // A 200 response still lists the keys S3 did not delete.
      for (const error of out.errors ?? []) {
        refused.push(error);
      }
    }
    if (refused.length > 0) {
      const first = refused[0];
      throw new PortError(
        `DeleteObjects error: ${refused.length} of ${length} objects not deleted, first ${first.key ?? ""}: ${first.code ?? ""}: ${first.message ?? ""}`,
      );
    }
  }

  async copy(ctx: Context, from: string, to: string): Promise<void> {
    const client = await this.client();
    try {
      await client.copyObject(ctx, {
        bucket: this.bucket,
        copySource: this.bucket + "/" + S3Store.escapeCopySourceKey(from),
        key: to,
      });
    } catch (err) {
      throw wrapError(`copy ${from} -> ${to}`, err);
    }
  }

  // escapeCopySourceKey escapes a key per segment: CopySource takes
  // "bucket/key" with the slashes between segments left as they are, and S3
  // decodes it like a query string, so a literal "+" must be encoded.
  private static escapeCopySourceKey(key: string): string {
    const segments = key.split("/");
    for (let i = 0; i < segments.length; i++) {
      segments[i] = uriEncode(segments[i]).replaceAll("%20", "+");
    }
    return segments.join("/");
  }

  async list(ctx: Context, prefix: string): Promise<string[] | null> {
    const client = await this.client();
    let keys: string[] | null = null;
    const paginator = client.newListObjectsV2Paginator({ bucket: this.bucket, prefix });
    while (paginator.hasMorePages()) {
      let page: ListPage;
      try {
        page = await paginator.nextPage(ctx);
      } catch (err) {
        throw wrapError("ListObjectsV2 error", err);
      }
      for (const object of page.contents ?? []) {
        (keys ??= []).push(dereference(object.key));
      }
    }
    return keys;
  }

  async listPrefixes(ctx: Context, prefix: string): Promise<string[] | null> {
    const client = await this.client();
    let names: string[] | null = null;
    const paginator = client.newListObjectsV2Paginator({ bucket: this.bucket, prefix, delimiter: "/" });
    while (paginator.hasMorePages()) {
      let page: ListPage;
      try {
        page = await paginator.nextPage(ctx);
      } catch (err) {
        throw wrapError("ListObjectsV2 error", err);
      }
      for (const common of page.commonPrefixes ?? []) {
        const commonPrefix = dereference(common.prefix);
        const name = commonPrefix.startsWith(prefix) ? commonPrefix.slice(prefix.length) : commonPrefix;
        (names ??= []).push(name.endsWith("/") ? name.slice(0, -1) : name);
      }
    }
    return names;
  }

  async presignPut(ctx: Context, key: string): Promise<UploadRequest> {
    const client = await this.client();
    let url: string;
    try {
      const { region, endpoint, credentials } = await this.dependencies.resolveSigning(ctx, client, this.bucket);
      url = await presignPutObject(endpoint, key, region, credentials, this.dependencies.clock.now(), 15 * 60);
    } catch (err) {
      throw wrapError("error presigning URL", err);
    }
    return { url, method: "PUT" };
  }
}

export interface Context {
  signal: AbortSignal;
  values?: ReadonlyMap<unknown, unknown>;
  deadline?: bigint;
}

interface Timestamp {
  seconds: bigint;
  nanos: number;
}

export interface BucketFile {
  reader: ReadableStream<Uint8Array>;
  createdAt: Timestamp;
}

// UploadRequest describes a PUT, including optional per-file authorization headers.
export interface UploadRequest {
  url: string;
  method: string;
  headers?: Readonly<Record<string, string>>;
}

interface ObjectInput {
  bucket: string;
  key: string;
}

interface DeleteError {
  key?: string | null;
  code?: string | null;
  message?: string | null;
}

interface ListPage {
  contents?: readonly { key: string | null }[] | null;
  commonPrefixes?: readonly { prefix: string | null }[] | null;
}

interface ListPaginator {
  hasMorePages(): boolean;
  nextPage(ctx: Context): Promise<ListPage>;
}

export interface S3Client {
  headObject(ctx: Context, input: ObjectInput): Promise<unknown>;
  getObject(ctx: Context, input: ObjectInput): Promise<{ body: ReadableStream<Uint8Array>; lastModified: Timestamp | null }>;
  putObject(ctx: Context, input: ObjectInput & { body: ReadableStream<Uint8Array> }): Promise<unknown>;
  deleteObject(ctx: Context, input: ObjectInput): Promise<unknown>;
  deleteObjects(ctx: Context, input: {
    bucket: string;
    delete: { objects: readonly { key: string }[]; quiet: true };
  }): Promise<{ errors?: readonly DeleteError[] | null }>;
  copyObject(ctx: Context, input: ObjectInput & { copySource: string }): Promise<unknown>;
  newListObjectsV2Paginator(input: { bucket: string; prefix: string; delimiter?: "/" }): ListPaginator;
}

interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

type ErrorClass = abstract new (...args: never[]) => Error;

export interface Dependencies {
  // TODO(port): wire the S3 client, paginator, and SDK error types (G-18)
  getS3Client(): S3Client | Promise<S3Client>;
  notFound: ErrorClass;
  noSuchKey: ErrorClass;
  // TODO(port): wire bucket endpoint resolution and the credential provider (G-18)
  resolveSigning(ctx: Context, client: S3Client, bucket: string): Promise<{
    // Resolved bucket URL, with the bucket in the host or path.
    endpoint: URL;
    region: string;
    credentials: Credentials;
  }>;
  clock: { now(): Date };
  // TODO(port): wire requirePrefix from the mirrored objectstore interface (PORTING §15 / G-18)
  requirePrefix(prefix: string): void;
}

async function presignPutObject(endpoint: URL, key: string, region: string, credentials: Credentials, time: Date, expires: number): Promise<string> {
  const algorithm = "AWS4-HMAC-SHA256";
  const amzDate = time.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const signedHeaders = "host";
  const params = new URLSearchParams(endpoint.search);
  params.set("X-Amz-Algorithm", algorithm);
  params.set("X-Amz-Credential", `${credentials.accessKeyId}/${scope}`);
  params.set("X-Amz-Date", amzDate);
  params.set("X-Amz-Expires", expires.toString(10));
  params.set("X-Amz-SignedHeaders", signedHeaders);
  if (credentials.sessionToken) {
    params.set("X-Amz-Security-Token", credentials.sessionToken);
  }
  params.set("x-id", "PutObject");
  params.delete("X-Amz-Signature");
  const query = [...params]
    .map(([name, value]) => [uriEncode(name), uriEncode(value)])
    .sort(([aName, aValue], [bName, bValue]) => {
      const a = aName === bName ? aValue : aName;
      const b = aName === bName ? bValue : bName;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const path = endpoint.pathname.replace(/\/$/, "") + "/" + key.split("/").map(uriEncode).join("/");
  const canonicalRequest = ["PUT", path, query, `host:${endpoint.host}\n`, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(canonicalRequest));
  const stringToSign = [algorithm, amzDate, scope, hex(hash)].join("\n");

  const dateKey = await hmac(encoder.encode("AWS4" + credentials.secretAccessKey), date);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, "s3");
  const signingKey = await hmac(serviceKey, "aws4_request");
  const signature = await hmac(signingKey, stringToSign);

  return `${endpoint.origin}${path}?${query}&X-Amz-Signature=${hex(signature)}`;
}

function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    "%" + char.codePointAt(0)!.toString(16).toUpperCase(),
  );
}

async function hmac(key: BufferSource, value: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(value));
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// TODO(port): import the shared PortError and errorsAs implementation (PORTING D-1 / G-24)
class PortError extends Error {
  override readonly name = "PortError";
  readonly code: string = "";
  readonly causes: unknown[];

  constructor(message: string, causes: unknown[] = []) {
    super(message, causes.length === 0 ? undefined : { cause: causes[0] });
    this.causes = causes;
  }
}

function wrapError(prefix: string, cause: unknown): PortError {
  return new PortError(`${prefix}: ${cause instanceof Error ? cause.message : String(cause)}`, [cause]);
}

function errorsAs(err: unknown, target: ErrorClass): boolean {
  if (err instanceof target) {
    return true;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  if ("causes" in err && Array.isArray(err.causes)) {
    return err.causes.some((cause: unknown) => errorsAs(cause, target));
  }
  return errorsAs(err.cause, target);
}

function dereference<T>(value: T | null): T {
  if (value === null) {
    throw new Error("runtime error: invalid memory address or nil pointer dereference");
  }
  return value;
}
