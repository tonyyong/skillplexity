import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { loadV4SearchDocumentsChunked } from "./schema-v4.js";
import type { SearchDocumentSummary } from "./search-engine.js";

export const SEARCH_WARMUP_MAGIC = "SKW1";
export const SEARCH_WARMUP_VERSION = 1;
export const SEARCH_WARMUP_META_KEY = "search_warmup_stamp";

const MAX_HEADER_BYTES = 4096;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;

interface SearchWarmupHeader {
  version: number;
  stamp: string;
  docsCount: number;
  vectorBytes: number;
  docsJsonBytes: number;
  payloadSha256: string;
}

type SerializedLeanDoc = Omit<SearchDocumentSummary, "embedding"> & {
  vl: number;
};

export interface SearchWarmupWriteResult {
  path: string;
  bytes: number;
  docsCount: number;
  stamp: string;
}

export interface SearchWarmupLoadResult {
  docs: SearchDocumentSummary[];
  readMs: number;
  parseMs: number;
  stamp: string;
}

export function warmupSnapshotPath(dbPath: string): string {
  const trimmed = dbPath.trim();
  if (!trimmed || trimmed === ":memory:") return "";
  return `${path.resolve(trimmed)}.warmup.bin`;
}

function readDbWarmupStamp(db: DatabaseSync): string | null {
  try {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(SEARCH_WARMUP_META_KEY) as { value?: unknown } | undefined;
    return typeof row?.value === "string" && row.value.trim().length > 0 ? row.value.trim() : null;
  } catch {
    return null;
  }
}

export function invalidateSearchWarmupSnapshot(db: DatabaseSync, dbPath: string): void {
  try {
    db.prepare("DELETE FROM meta WHERE key = ?").run(SEARCH_WARMUP_META_KEY);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table:\s*meta/i.test(msg)) {
      console.warn(`[search-warmup] Failed to clear ${SEARCH_WARMUP_META_KEY}: ${msg}`);
    }
  }
  const snapPath = warmupSnapshotPath(dbPath);
  if (snapPath) {
    try {
      fs.rmSync(snapPath, { force: true });
    } catch {
    }
  }
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((x) => typeof x === "string");
}

function projectSnapshotDoc(
  raw: unknown,
  vecBacking: Buffer,
  vecOffset: number,
): { doc: SearchDocumentSummary; nextOffset: number } | null {
  if (!isPlainRecord(raw)) return null;
  const vl = raw.vl;
  if (typeof vl !== "number" || !Number.isInteger(vl) || vl < 0 || vecOffset + vl > vecBacking.byteLength) {
    return null;
  }
  if (
    typeof raw.objectId !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.summary !== "string" ||
    typeof raw.executionMode !== "string" ||
    typeof raw.accessTier !== "string" ||
    typeof raw.language !== "string" ||
    typeof raw.lastUpdated !== "string" ||
    !isStringArray(raw.markets) ||
    !isStringArray(raw.assetClasses) ||
    !isStringArray(raw.tags) ||
    !isStringArray(raw.envVars) ||
    typeof raw.downloads !== "number" ||
    !Number.isFinite(raw.downloads) ||
    typeof raw.stars !== "number" ||
    !Number.isFinite(raw.stars) ||
    typeof raw.skillMdHead !== "string"
  ) {
    return null;
  }
  const doc: SearchDocumentSummary = {
    objectId: raw.objectId,
    name: raw.name,
    summary: raw.summary,
    executionMode: raw.executionMode,
    accessTier: raw.accessTier,
    language: raw.language,
    lastUpdated: raw.lastUpdated,
    markets: raw.markets,
    assetClasses: raw.assetClasses,
    tags: raw.tags,
    envVars: raw.envVars,
    downloads: raw.downloads,
    stars: raw.stars,
    skillMdHead: raw.skillMdHead,
    embedding: new Uint8Array(vecBacking.buffer, vecBacking.byteOffset + vecOffset, vl),
  };
  if (typeof raw.primaryVersionId === "string") doc.primaryVersionId = raw.primaryVersionId;
  if (raw.entryPath === null || typeof raw.entryPath === "string") doc.entryPath = raw.entryPath;
  if (typeof raw.isLean === "boolean") doc.isLean = raw.isLean;
  if (typeof raw.cardMode === "string") doc.cardMode = raw.cardMode;
  if (typeof raw.cardDataInput === "string") doc.cardDataInput = raw.cardDataInput;
  if (typeof raw.installReadiness === "string") doc.installReadiness = raw.installReadiness;
  if (typeof raw.scriptsCount === "number" && Number.isFinite(raw.scriptsCount)) doc.scriptsCount = raw.scriptsCount;
  if (typeof raw.securityStatus === "string") doc.securityStatus = raw.securityStatus;
  if (typeof raw.implementationQuality === "string") doc.implementationQuality = raw.implementationQuality;
  if (typeof raw.liveTrading === "string") doc.liveTrading = raw.liveTrading;
  if (typeof raw.cardExpectedInput === "string") doc.cardExpectedInput = raw.cardExpectedInput;
  if (isStringArray(raw.cardCapabilities)) doc.cardCapabilities = raw.cardCapabilities;
  if (isStringArray(raw.cardLimitations)) doc.cardLimitations = raw.cardLimitations;
  if (typeof raw.cardDistilledMd === "string") doc.cardDistilledMd = raw.cardDistilledMd;
  if (isStringArray(raw.investmentPhilosophy)) doc.investmentPhilosophy = raw.investmentPhilosophy;
  if (isStringArray(raw.dataProviders)) doc.dataProviders = raw.dataProviders;
  if (isStringArray(raw.outboundHosts)) doc.outboundHosts = raw.outboundHosts;
  return { doc, nextOffset: vecOffset + vl };
}

export async function writeSearchWarmupSnapshot(
  db: DatabaseSync,
  dbPath: string,
): Promise<SearchWarmupWriteResult | null> {
  const snapPath = warmupSnapshotPath(dbPath);
  if (!snapPath) return null;

  const docs = await loadV4SearchDocumentsChunked(db, { lean: true, chunkSize: 500 });
  const vecChunks: Uint8Array[] = [];
  let vectorBytes = 0;
  const serializedDocs: SerializedLeanDoc[] = [];

  for (const doc of docs) {
    const { embedding, ...rest } = doc;
    const vl = embedding.byteLength;
    if (vl > 0) {
      vecChunks.push(embedding);
      vectorBytes += vl;
    }
    serializedDocs.push({ ...rest, vl });
  }

  const vecBuf = Buffer.concat(vecChunks, vectorBytes);
  const docsJsonBuf = Buffer.from(JSON.stringify(serializedDocs), "utf8");
  const payloadHash = crypto.createHash("sha256");
  payloadHash.update(vecBuf);
  payloadHash.update(docsJsonBuf);
  const payloadSha256 = payloadHash.digest("hex");
  const stamp = crypto.randomBytes(16).toString("hex");

  const header: SearchWarmupHeader = {
    version: SEARCH_WARMUP_VERSION,
    stamp,
    docsCount: docs.length,
    vectorBytes,
    docsJsonBytes: docsJsonBuf.byteLength,
    payloadSha256,
  };
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.allocUnsafe(8);
  prefix.write(SEARCH_WARMUP_MAGIC, 0, 4, "ascii");
  prefix.writeUInt32LE(headerBuf.byteLength, 4);

  fs.mkdirSync(path.dirname(snapPath), { recursive: true });
  const tmpPath = `${snapPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const totalBytes = prefix.byteLength + headerBuf.byteLength + vecBuf.byteLength + docsJsonBuf.byteLength;
  try {
    fs.writeFileSync(tmpPath, Buffer.concat([prefix, headerBuf, vecBuf, docsJsonBuf], totalBytes));
    fs.renameSync(tmpPath, snapPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
    }
    throw err;
  }

  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(SEARCH_WARMUP_META_KEY, stamp);
  return {
    path: snapPath,
    bytes: totalBytes,
    docsCount: docs.length,
    stamp,
  };
}

export function loadSearchWarmupSnapshot(
  db: DatabaseSync,
  dbPath: string,
): SearchWarmupLoadResult | null {
  const snapPath = warmupSnapshotPath(dbPath);
  if (!snapPath) return null;

  const tReadStart = Date.now();
  const dbStamp = readDbWarmupStamp(db);
  if (!dbStamp) return null;

  let buf: Buffer;
  try {
    const st = fs.statSync(snapPath);
    if (!st.isFile() || st.size < 8 || st.size > MAX_SNAPSHOT_BYTES) return null;
    buf = fs.readFileSync(snapPath);
    if (buf.byteLength < 8 || buf.byteLength > MAX_SNAPSHOT_BYTES) return null;
  } catch {
    return null;
  }

  if (buf.toString("ascii", 0, 4) !== SEARCH_WARMUP_MAGIC) return null;
  const headerLen = buf.readUInt32LE(4);
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || 8 + headerLen > buf.byteLength) return null;

  let rawHeader: unknown;
  try {
    rawHeader = JSON.parse(buf.toString("utf8", 8, 8 + headerLen)) as unknown;
  } catch {
    return null;
  }
  if (!isPlainRecord(rawHeader)) return null;

  const version = rawHeader.version;
  const stamp = rawHeader.stamp;
  const docsCount = rawHeader.docsCount;
  const vectorBytes = rawHeader.vectorBytes;
  const docsJsonBytes = rawHeader.docsJsonBytes;
  const payloadSha256 = rawHeader.payloadSha256;

  if (
    version !== SEARCH_WARMUP_VERSION ||
    typeof stamp !== "string" ||
    stamp !== dbStamp ||
    typeof docsCount !== "number" ||
    !Number.isInteger(docsCount) ||
    docsCount < 0 ||
    typeof vectorBytes !== "number" ||
    !Number.isInteger(vectorBytes) ||
    vectorBytes < 0 ||
    typeof docsJsonBytes !== "number" ||
    !Number.isInteger(docsJsonBytes) ||
    docsJsonBytes < 0 ||
    typeof payloadSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(payloadSha256)
  ) {
    return null;
  }

  const vecStart = 8 + headerLen;
  const jsonStart = vecStart + vectorBytes;
  if (jsonStart + docsJsonBytes !== buf.byteLength) return null;

  const vecSlice = buf.subarray(vecStart, jsonStart);
  const jsonSlice = buf.subarray(jsonStart, jsonStart + docsJsonBytes);
  const actualHash = crypto.createHash("sha256").update(vecSlice).update(jsonSlice).digest("hex");
  const expectedBuf = Buffer.from(payloadSha256, "hex");
  const actualBuf = Buffer.from(actualHash, "hex");
  if (expectedBuf.byteLength !== actualBuf.byteLength || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }
  const readMs = Date.now() - tReadStart;

  const tParseStart = Date.now();
  let parsedDocs: unknown;
  try {
    parsedDocs = JSON.parse(jsonSlice.toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsedDocs) || parsedDocs.length !== docsCount) return null;

  const vecBacking = Buffer.from(vecSlice);
  const docs: SearchDocumentSummary[] = [];
  let vecOffset = 0;
  for (let i = 0; i < parsedDocs.length; i += 1) {
    const projected = projectSnapshotDoc(parsedDocs[i], vecBacking, vecOffset);
    if (!projected) return null;
    docs.push(projected.doc);
    vecOffset = projected.nextOffset;
  }
  if (vecOffset !== vecBacking.byteLength) return null;
  const parseMs = Date.now() - tParseStart;

  return { docs, readMs, parseMs, stamp };
}
