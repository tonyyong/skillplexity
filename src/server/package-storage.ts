import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { streamingUnzipBounded } from "../crawlers/package.js";
import { packagesDirPath, resolveStoredZipPath } from "../crawlers/package-store.js";

const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

let cachedToken: { value: string; expiresAt: number } | null = null;

export function getGcsBucketName(): string {
  return process.env.SKILL_PACKAGES_BUCKET?.trim() ?? "";
}

export function toGcsObjectKey(zipKey: string): string {
  const base = path.basename(zipKey.replace(/\\/g, "/"));
  if (!base || base === "." || base === ".." || base.includes("..")) {
    throw new Error(`Invalid package zip key: ${zipKey}`);
  }
  return `packages/${base}`;
}

async function getGcsAccessToken(): Promise<string | null> {
  const envToken = process.env.GCS_ACCESS_TOKEN?.trim();
  if (envToken) return envToken;

  if (cachedToken && Date.now() < cachedToken.expiresAt - 60_000) {
    return cachedToken.value;
  }

  try {
    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) return null;
    cachedToken = {
      value: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return cachedToken.value;
  } catch {
    return null;
  }
}

export class PackageStorageUpstreamError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "PackageStorageUpstreamError";
    this.status = status;
  }
}

function isConfinedPath(candidate: string, allowedRoot: string): boolean {
  try {
    const resolvedRoot = fs.existsSync(allowedRoot) ? fs.realpathSync(allowedRoot) : path.resolve(allowedRoot);
    const resolvedCand = fs.existsSync(candidate) ? fs.realpathSync(candidate) : path.resolve(candidate);
    const rel = path.relative(resolvedRoot, resolvedCand);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

export async function readPackageZipBytes(zipKey: string | null | undefined): Promise<Uint8Array | null> {
  if (!zipKey) return null;

  try {
    if (process.env.VITEST && path.isAbsolute(zipKey) && fs.existsSync(zipKey)) {
      return new Uint8Array(fs.readFileSync(zipKey));
    }
    const allowedPackagesDir = packagesDirPath();
    const base = path.basename(zipKey);
    if (base && !base.includes("..") && base.endsWith(".zip")) {
      const byBasename = path.join(allowedPackagesDir, base);
      if (isConfinedPath(byBasename, allowedPackagesDir) && fs.existsSync(byBasename)) {
        return new Uint8Array(fs.readFileSync(byBasename));
      }
    }
    const localAbs = resolveStoredZipPath(zipKey);
    if (isConfinedPath(localAbs, allowedPackagesDir) && fs.existsSync(localAbs)) {
      return new Uint8Array(fs.readFileSync(localAbs));
    }
  } catch {
  }

  const bucket = getGcsBucketName();
  if (!bucket) return null;
  const objectKey = toGcsObjectKey(zipKey);
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectKey)}?alt=media`;

  const headers: Record<string, string> = {};
  const token = await getGcsAccessToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new PackageStorageUpstreamError(
      `GCS network error fetching ${objectKey}: ${err instanceof Error ? err.message : String(err)}`,
      503,
    );
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new PackageStorageUpstreamError(
      `GCS upstream error HTTP ${res.status} fetching ${objectKey}`,
      res.status >= 500 ? 502 : 503,
    );
  }
  return new Uint8Array(await res.arrayBuffer());
}

function normalizeRel(p: string): string {
  return p.replace(/^\/+|\/+$/g, "").toLowerCase();
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function extractFileFromZipBytes(
  zipBytes: Uint8Array,
  relPath: string,
  rootDir = "",
  expectedSha256?: string,
): { bytes: Uint8Array; zipEntry: string } | null {
  const relNorm = normalizeRel(relPath);
  const rootNorm = normalizeRel(rootDir);
  const scopedTarget = rootNorm ? `${rootNorm}/${relNorm}` : relNorm;

  const res = streamingUnzipBounded(zipBytes, {
    maxFileBytes: MAX_SINGLE_FILE_BYTES,
    failOnFileOversize: true,
    filter: (name) => {
      const n = normalizeRel(name);
      if (rootNorm) {
        return n === scopedTarget || n.endsWith(`/${scopedTarget}`);
      }
      return n === relNorm || n.endsWith(`/${relNorm}`);
    },
  });
  if (!res.ok) return null;

  const pairs = Object.entries(res.entries);
  if (pairs.length === 0) return null;
  if (expectedSha256) {
    for (const [zipEntry, bytes] of pairs) {
      if (sha256Hex(bytes) === expectedSha256) return { bytes, zipEntry };
    }

    return null;
  }
  pairs.sort((a, b) => a[0].length - b[0].length);
  return { bytes: pairs[0][1], zipEntry: pairs[0][0] };
}
