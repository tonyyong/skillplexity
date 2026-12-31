import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DEMO_DB_PATH } from "../../src/core/db.js";
import { dotInt8, l2Normalize, type DecisionAnswer, type GeminiV3Client } from "../../src/core/gemini-client.js";
import {
  clearSearchWarmupStamp,
  hasSearchWarmupSnapshot,
  invalidateSearchWarmupSnapshot,
  loadSearchWarmupSnapshot,
  preTouchObjectsFts,
  SEARCH_WARMUP_MAGIC,
  SEARCH_WARMUP_META_KEY,
  SEARCH_WARMUP_VERSION,
  warmupSnapshotPath,
  writeSearchWarmupSnapshot,
} from "../../src/core/search-warmup.js";
import { createV3App } from "../../src/server/api.js";
import type { TelemetryRecord } from "../../src/server/telemetry.js";

describe("pre-serialized cold-start search warmup snapshot and parallel embed", () => {
  it("round-trips lean search docs, verifies checksum and stamp, and fails closed on tampering or invalidation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skp-warmup-"));
    const dbFile = path.join(tmp, "demo-copy.db");
    fs.copyFileSync(DEMO_DB_PATH, dbFile);
    const db = new DatabaseSync(dbFile);
    try {
      expect(warmupSnapshotPath(":memory:")).toBe("");
      expect(loadSearchWarmupSnapshot(db, ":memory:")).toBeNull();
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();

      const written = await writeSearchWarmupSnapshot(db, dbFile);
      expect(written).not.toBeNull();
      expect(fs.existsSync(warmupSnapshotPath(dbFile))).toBe(true);

      const loaded = loadSearchWarmupSnapshot(db, dbFile);
      expect(loaded).not.toBeNull();
      expect(loaded?.docs.length).toBe(written?.docsCount);
      expect(loaded?.readMs).toBeGreaterThanOrEqual(0);
      expect(loaded?.parseMs).toBeGreaterThanOrEqual(0);

      const queryVec = l2Normalize(Array.from({ length: 768 }, (_, i) => Math.sin(i * 0.13)));
      const firstDoc = loaded?.docs[0];
      expect(firstDoc?.embedding.byteLength).toBe(772);
      expect(Number.isFinite(dotInt8(queryVec, firstDoc?.embedding ?? new Uint8Array(0)))).toBe(true);

      const origBuf = fs.readFileSync(warmupSnapshotPath(dbFile));
      const tampered = Buffer.from(origBuf);
      tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0x01;
      fs.writeFileSync(warmupSnapshotPath(dbFile), tampered);
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();

      fs.writeFileSync(warmupSnapshotPath(dbFile), origBuf);
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
        SEARCH_WARMUP_META_KEY,
        "stale-stamp",
      );
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();

      invalidateSearchWarmupSnapshot(db, dbFile);
      expect(fs.existsSync(warmupSnapshotPath(dbFile))).toBe(false);
      const row = db
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get(SEARCH_WARMUP_META_KEY) as { value?: string } | undefined;
      expect(row).toBeUndefined();

      const buildSynthetic = (headerObj: unknown, docsPayload: string, stamp: string): Buffer => {
        const docsBuf = Buffer.from(docsPayload, "utf8");
        const sha = crypto.createHash("sha256").update(docsBuf).digest("hex");
        const hdr = headerObj === undefined
          ? { version: SEARCH_WARMUP_VERSION, stamp, docsCount: 1, vectorBytes: 0, docsJsonBytes: docsBuf.byteLength, payloadSha256: sha }
          : headerObj;
        const hdrBuf = Buffer.from(JSON.stringify(hdr), "utf8");
        const prefix = Buffer.allocUnsafe(8);
        prefix.write(SEARCH_WARMUP_MAGIC, 0, 4, "ascii");
        prefix.writeUInt32LE(hdrBuf.byteLength, 4);
        return Buffer.concat([prefix, hdrBuf, docsBuf]);
      };
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(SEARCH_WARMUP_META_KEY, "syn-stamp");
      fs.writeFileSync(warmupSnapshotPath(dbFile), buildSynthetic(null, "[]", "syn-stamp"));
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();
      fs.writeFileSync(warmupSnapshotPath(dbFile), buildSynthetic(undefined, "[null]", "syn-stamp"));
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();
      fs.writeFileSync(warmupSnapshotPath(dbFile), buildSynthetic(undefined, '[{"vl":0,"objectId":"obj:x"}]', "syn-stamp"));
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses snapshot warmup with a single parallel embed call and falls back cleanly to sqlite when invalid", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skp-warmup-app-"));
    const dbFile = path.join(tmp, "demo-app.db");
    fs.copyFileSync(DEMO_DB_PATH, dbFile);
    const prepDb = new DatabaseSync(dbFile);
    await writeSearchWarmupSnapshot(prepDb, dbFile);
    prepDb.close();

    const eventsSnap: TelemetryRecord[] = [];
    const vec = l2Normalize(Array.from({ length: 768 }, (_, i) => Math.sin(i * 0.17)));
    let embedCalls = 0;
    const makeClient = (): GeminiV3Client =>
      ({
        embedText: async () => {
          embedCalls += 1;
          return vec;
        },
        decide: async (_p: string, q: Record<string, unknown>) => {
          const answers: Record<string, DecisionAnswer> = {};
          for (const k of Object.keys(q)) answers[k] = { type: "noul", noul: 0.9, confidence: 0.9 };
          return { answers, latencyMs: 1, usage: { total_input_tokens: 10, total_output_tokens: 0 } };
        },
      }) as unknown as GeminiV3Client;

    const { app, db } = createV3App({
      dbPath: dbFile,
      geminiClient: makeClient(),
      enableLogger: false,
      telemetrySink: (rec) => eventsSnap.push(rec),
    });
    const postSearch = (target: typeof app, id: number, query: string) =>
      target.request(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "search_skills", arguments: { query, limit: 3 } },
          }),
        }),
      );

    try {
      const r1 = await postSearch(app, 1, "stock screener");
      expect(r1.status).toBe(200);
      const body1 = (await r1.json()) as { result: { content: { text: string }[] } };
      const payload1 = JSON.parse(body1.result.content[0].text) as Record<string, unknown>;
      expect(payload1.warmupSource).toBeUndefined();
      expect(payload1.warmupMs).toBeUndefined();
      expect(embedCalls).toBe(1);
      const ev1 = eventsSnap.find((e) => e.event === "mcp_search");
      expect(ev1?.warmupSource).toBe("snapshot");
      expect(typeof ev1?.warmupMs).toBe("number");

      const r2 = await postSearch(app, 2, "earnings valuation");
      expect(r2.status).toBe(200);
      const evs = eventsSnap.filter((e) => e.event === "mcp_search");
      expect(evs[1]?.warmupSource).toBeUndefined();
      expect(evs[1]?.warmupMs).toBeUndefined();
      expect(embedCalls).toBe(2);
    } finally {
      db.close();
    }

    fs.writeFileSync(warmupSnapshotPath(dbFile), Buffer.from("CORRUPT"));
    const eventsFallback: TelemetryRecord[] = [];
    const fallbackApp = createV3App({
      dbPath: dbFile,
      geminiClient: makeClient(),
      enableLogger: false,
      telemetrySink: (rec) => eventsFallback.push(rec),
    });
    try {
      const r3 = await postSearch(fallbackApp.app, 3, "stock screener");
      expect(r3.status).toBe(200);
      const ev3 = eventsFallback.find((e) => e.event === "mcp_search");
      expect(ev3?.warmupSource).toBe("sqlite");
    } finally {
      fallbackApp.db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("pre-touches objects_fts shadow tables safely and skips cleanly when absent", async () => {
    const memDb = new DatabaseSync(":memory:");
    try {
      const skipped = await preTouchObjectsFts(memDb);
      expect(skipped.skipped).toBe(true);
      expect(skipped.touchedPages).toBe(0);
    } finally {
      memDb.close();
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skp-fts-pretouch-"));
    const dbFile = path.join(tmp, "demo-fts.db");
    fs.copyFileSync(DEMO_DB_PATH, dbFile);
    const db = new DatabaseSync(dbFile);
    try {
      const res = await preTouchObjectsFts(db, 16);
      expect(res.skipped).toBe(false);
      expect(res.touchedPages).toBeGreaterThan(0);
      expect(res.totalBytes).toBeGreaterThan(0);
      expect(res.elapsedMs).toBeGreaterThanOrEqual(0);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles oversized FTS5 ids, overflow blobs, and concurrent invalidation safely", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skp-warmup-edge-"));
    const dbFile = path.join(tmp, "edge.db");
    fs.copyFileSync(DEMO_DB_PATH, dbFile);
    const db = new DatabaseSync(dbFile);
    try {
      const written = await writeSearchWarmupSnapshot(db, dbFile);
      expect(written).not.toBeNull();
      expect(hasSearchWarmupSnapshot(db, dbFile)).toBe(true);

      const bigDb = new DatabaseSync(":memory:");
      try {
        bigDb.exec(
          "CREATE TABLE objects_fts_data (id INTEGER PRIMARY KEY, block BLOB); " +
            "CREATE TABLE objects_fts_docsize (id INTEGER PRIMARY KEY, sz BLOB); " +
            "CREATE TABLE objects_fts_idx (segid INT, term BLOB, pgno INT, PRIMARY KEY(segid, term));",
        );
        bigDb.exec(
          "INSERT INTO objects_fts_data (id, block) VALUES (1, zeroblob(8192)), (9007199254740993, zeroblob(1024)); " +
            "INSERT INTO objects_fts_docsize (id, sz) VALUES (9007199254740993, zeroblob(8));",
        );
        const ftsRes = await preTouchObjectsFts(bigDb, 16);
        expect(ftsRes.skipped).toBe(false);
        expect(ftsRes.touchedPages).toBe(2);
        expect(ftsRes.totalBytes).toBe(9216);
      } finally {
        bigDb.close();
      }

      const other = new DatabaseSync(dbFile);
      try {
        clearSearchWarmupStamp(other);
        expect(hasSearchWarmupSnapshot(db, dbFile)).toBe(false);
        other.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
          SEARCH_WARMUP_META_KEY,
          "mismatched-stamp",
        );
        expect(hasSearchWarmupSnapshot(db, dbFile)).toBe(false);
        expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();
        other.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
          SEARCH_WARMUP_META_KEY,
          written?.stamp ?? "",
        );
        expect(hasSearchWarmupSnapshot(db, dbFile)).toBe(true);

        other.exec("BEGIN IMMEDIATE");
        other.prepare("UPDATE object_versions SET security_status = 'suspicious'").run();
        clearSearchWarmupStamp(other);
        other.exec("COMMIT");
      } finally {
        other.close();
      }
      expect(hasSearchWarmupSnapshot(db, dbFile)).toBe(false);
      expect(loadSearchWarmupSnapshot(db, dbFile)).toBeNull();
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
