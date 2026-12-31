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

export interface PreTouchFtsResult {
  touchedPages: number;
  totalBytes: number;
  elapsedMs: number;
  skipped: boolean;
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

function readDbDataVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
  return typeof row?.data_version === "number" ? row.data_version : 0;
}

export function hasSearchWarmupSnapshot(db: DatabaseSync, dbPath: string): boolean {
  const snapPath = warmupSnapshotPath(dbPath);
  if (!snapPath) return false;
  const dbStamp = readDbWarmupStamp(db);
  if (!dbStamp) return false;
  let fd: number | null = null;
  try {
    const st = fs.statSync(snapPath);
    if (!st.isFile() || st.size < 8 || st.size > MAX_SNAPSHOT_BYTES) return false;
    fd = fs.openSync(snapPath, "r");
    const prefix = Buffer.allocUnsafe(8);
    if (fs.readSync(fd, prefix, 0, 8, 0) !== 8) return false;
    if (prefix.toString("ascii", 0, 4) !== SEARCH_WARMUP_MAGIC) return false;
    const headerLen = prefix.readUInt32LE(4);
    if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || 8 + headerLen > st.size) return false;
    const headerBuf = Buffer.allocUnsafe(headerLen);
    if (fs.readSync(fd, headerBuf, 0, headerLen, 8) !== headerLen) return false;
    const rawHeader = JSON.parse(headerBuf.toString("utf8")) as unknown;
    if (!isPlainRecord(rawHeader)) return false;
    return (
      rawHeader.version === SEARCH_WARMUP_VERSION &&
      rawHeader.stamp === dbStamp &&
      typeof rawHeader.vectorBytes === "number" &&
      Number.isInteger(rawHeader.vectorBytes) &&
      rawHeader.vectorBytes >= 0 &&
      typeof rawHeader.docsJsonBytes === "number" &&
      Number.isInteger(rawHeader.docsJsonBytes) &&
      rawHeader.docsJsonBytes >= 0 &&
      8 + headerLen + rawHeader.vectorBytes + rawHeader.docsJsonBytes === st.size
    );
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}

export function clearSearchWarmupStamp(db: DatabaseSync): void {
  try {
    db.prepare("DELETE FROM meta WHERE key = ?").run(SEARCH_WARMUP_META_KEY);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table:\s*meta/i.test(msg)) {
      throw err;
    }
  }
}

export function removeSearchWarmupSnapshotFile(dbPath: string): void {
  const snapPath = warmupSnapshotPath(dbPath);
  if (snapPath) {
    try {
      fs.rmSync(snapPath, { force: true });
    } catch {
    }
  }
}

export function invalidateSearchWarmupSnapshot(db: DatabaseSync, dbPath: string): void {
  clearSearchWarmupStamp(db);
  removeSearchWarmupSnapshotFile(dbPath);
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

  const initialDataVersion = readDbDataVersion(db);
  const initialStamp = readDbWarmupStamp(db);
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
  const cleanupTmp = (): void => {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
    }
  };
  try {
    fs.writeFileSync(tmpPath, Buffer.concat([prefix, headerBuf, vecBuf, docsJsonBuf], totalBytes));
  } catch (err) {
    cleanupTmp();
    throw err;
  }

  let renamed = false;
  let beganTx = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    beganTx = true;
    const currentDataVersion = readDbDataVersion(db);
    const currentStamp = readDbWarmupStamp(db);
    if (currentDataVersion !== initialDataVersion || currentStamp !== initialStamp) {
      db.exec("ROLLBACK");
      beganTx = false;
      cleanupTmp();
      return null;
    }
    fs.renameSync(tmpPath, snapPath);
    renamed = true;
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(SEARCH_WARMUP_META_KEY, stamp);
    db.exec("COMMIT");
    beganTx = false;
  } catch (err) {
    if (beganTx) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
    }
    cleanupTmp();
    if (renamed) {
      removeSearchWarmupSnapshotFile(dbPath);
    }
    throw err;
  }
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

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function preTouchObjectsFts(
  db: DatabaseSync,
  chunkSize = 128,
): Promise<PreTouchFtsResult> {
  const t0 = Date.now();
  const safeChunk = Math.max(16, Math.min(1024, Math.trunc(chunkSize)));
  const chunkBig = BigInt(safeChunk);
  try {
    const tbl = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'objects_fts_data' LIMIT 1")
      .get() as { ok?: number } | undefined;
    if (!tbl?.ok) {
      return { touchedPages: 0, totalBytes: 0, elapsedMs: Date.now() - t0, skipped: true };
    }
    const firstStmt = db.prepare("SELECT id, block FROM objects_fts_data ORDER BY id ASC LIMIT ?");
    firstStmt.setReadBigInts(true);
    const nextStmt = db.prepare(
      "SELECT id, block FROM objects_fts_data WHERE id > ? ORDER BY id ASC LIMIT ?",
    );
    nextStmt.setReadBigInts(true);
    let lastId: bigint | null = null;
    let touchedPages = 0;
    let totalBytes = 0;
    for (;;) {
      const rows = (
        lastId === null ? firstStmt.all(chunkBig) : nextStmt.all(lastId, chunkBig)
      ) as { id: bigint; block: Uint8Array | null }[];
      if (rows.length === 0) break;
      for (const r of rows) {
        touchedPages += 1;
        totalBytes += r.block instanceof Uint8Array ? r.block.byteLength : 0;
        lastId = r.id;
      }
      if (rows.length < safeChunk) break;
      await yieldEventLoop();
    }
    await yieldEventLoop();
    const hasDocsize = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'objects_fts_docsize' LIMIT 1")
      .get() as { ok?: number } | undefined;
    if (hasDocsize?.ok) {
      const dsFirst = db.prepare("SELECT id FROM objects_fts_docsize ORDER BY id ASC LIMIT ?");
      dsFirst.setReadBigInts(true);
      const dsNext = db.prepare("SELECT id FROM objects_fts_docsize WHERE id > ? ORDER BY id ASC LIMIT ?");
      dsNext.setReadBigInts(true);
      let dsLast: bigint | null = null;
      for (;;) {
        const rows = (
          dsLast === null ? dsFirst.all(chunkBig) : dsNext.all(dsLast, chunkBig)
        ) as { id: bigint }[];
        if (rows.length === 0) break;
        dsLast = rows[rows.length - 1].id;
        if (rows.length < safeChunk) break;
        await yieldEventLoop();
      }
    }
    await yieldEventLoop();
    const hasIdx = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'objects_fts_idx' LIMIT 1")
      .get() as { ok?: number } | undefined;
    if (hasIdx?.ok) {
      db.prepare("SELECT segid, term FROM objects_fts_idx LIMIT 1").get();
    }
    return { touchedPages, totalBytes, elapsedMs: Date.now() - t0, skipped: false };
  } catch {
    return { touchedPages: 0, totalBytes: 0, elapsedMs: Date.now() - t0, skipped: true };
  }
}
