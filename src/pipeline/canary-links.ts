#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadEnv } from "../core/env.js";
import { resolveV3DbPath } from "../core/db.js";
import { mapWithConcurrency } from "../core/gemini-client.js";

export interface CanaryTarget {
  objectId: string;
  name: string;
  platform: string;
  url: string;
  downloads: number;
  isTopTen: boolean;
}

export interface CanaryProbeResult {
  objectId: string;
  name: string;
  platform: string;
  url: string;
  isTopTen: boolean;
  status: "ok" | "failed" | "rate_limited";
  httpStatus: number | null;
  reason: string | null;
  bytes?: number;
}

export interface CanaryPlatformStats {
  checked: number;
  ok: number;
  failed: number;
  rateLimited: number;
}

export interface CanaryReport {
  ok: boolean;
  totalChecked: number;
  totalOk: number;
  totalFailed: number;
  totalRateLimited: number;
  topTenFailed: number;
  passRate: number;
  minPassRate: number;
  byPlatform: Record<string, CanaryPlatformStats>;
  failures: CanaryProbeResult[];
}

const SKILLHUB_MIN_BYTES = 15000;
const MODELSCOPE_MIN_BYTES = 5000;
const PROBE_TIMEOUT_MS = 10000;
const PLATFORMS = ["github", "skillhub", "clawhub", "agentskill", "modelscope", "skillssh", "skillsmp"];

export function selectCanaryTargets(
  db: DatabaseSync,
  opts: { topN?: number; perPlatform?: number } = {},
): CanaryTarget[] {
  const topN = opts.topN ?? 25;
  const perPlatform = opts.perPlatform ?? 8;
  const targets: CanaryTarget[] = [];
  const seenUrl = new Set<string>();

  const topObjIds = (
    db
      .prepare("SELECT object_id FROM objects ORDER BY downloads DESC, object_id ASC LIMIT ?")
      .all(topN) as { object_id: string }[]
  ).map((r) => r.object_id);
  const topTenSet = new Set(topObjIds.slice(0, 10));

  const srcByObjStmt = db.prepare(
    `SELECT o.object_id, o.name, o.downloads, s.platform, s.url
     FROM objects o
     JOIN object_sources s ON s.object_id = o.object_id AND s.version_id = o.primary_version_id
     WHERE o.object_id = ?`,
  );

  for (const objId of topObjIds) {
    const objRows = srcByObjStmt.all(objId) as {
      object_id: string;
      name: string;
      downloads: number;
      platform: string;
      url: string;
    }[];
    for (const r of objRows) {
      const key = `${r.platform.toLowerCase()}|${r.url}`;
      if (seenUrl.has(key)) continue;
      seenUrl.add(key);
      targets.push({
        objectId: r.object_id,
        name: r.name,
        platform: r.platform.toLowerCase(),
        url: r.url,
        downloads: r.downloads,
        isTopTen: topTenSet.has(r.object_id),
      });
    }
  }

  for (const plat of PLATFORMS) {
    const platRows = db
      .prepare(
        `SELECT o.object_id, o.name, o.downloads, s.platform, s.url
         FROM objects o
         JOIN object_sources s ON s.object_id = o.object_id AND s.version_id = o.primary_version_id
         WHERE lower(s.platform) = ?
         ORDER BY o.downloads DESC, o.object_id ASC`,
      )
      .all(plat) as { object_id: string; name: string; downloads: number; platform: string; url: string }[];

    if (platRows.length === 0) continue;
    const stride = Math.max(1, Math.floor(platRows.length / perPlatform));
    let picked = 0;
    for (let i = 0; i < platRows.length && picked < perPlatform; i += stride) {
      const r = platRows[i];
      const key = `${plat}|${r.url}`;
      if (seenUrl.has(key)) continue;
      seenUrl.add(key);
      targets.push({
        objectId: r.object_id,
        name: r.name,
        platform: plat,
        url: r.url,
        downloads: r.downloads,
        isTopTen: false,
      });
      picked += 1;
    }
  }

  return targets;
}

export async function probeUpstreamUrl(
  target: CanaryTarget,
  opts: { fetchImpl?: typeof globalThis.fetch; githubToken?: string } = {},
): Promise<CanaryProbeResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const base = {
    objectId: target.objectId,
    name: target.name,
    platform: target.platform,
    url: target.url,
    isTopTen: target.isTopTen,
  };

  let parsed: URL;
  try {
    parsed = new URL(target.url);
  } catch {
    return { ...base, status: "failed", httpStatus: null, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:" || (parsed.port && parsed.port !== "443") || parsed.username || parsed.password) {
    return { ...base, status: "failed", httpStatus: null, reason: "unsafe_non_https_url" };
  }
  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);

  try {
    if (host === "clawhub.ai" || host === "www.clawhub.ai") {
      if (parts.length !== 2 || parts[0].toLowerCase() === "skills" || parts[0].toLowerCase() === "unknown") {
        return { ...base, status: "failed", httpStatus: null, reason: "legacy_unnamespaced_clawhub_url" };
      }
      const [owner, slug] = parts;
      const apiUrl = `https://clawhub.ai/api/skill?slug=${encodeURIComponent(slug)}&ownerHandle=${encodeURIComponent(owner)}`;
      const res = await fetchImpl(apiUrl, {
        headers: { Accept: "application/json", "User-Agent": "Skillplexity-Canary/1.0" },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (res.status === 429) {
        return { ...base, status: "rate_limited", httpStatus: 429, reason: "rate_limited" };
      }
      if (res.status === 200) {
        return { ...base, status: "ok", httpStatus: 200, reason: null };
      }
      return { ...base, status: "failed", httpStatus: res.status, reason: `clawhub_api_http_${res.status}` };
    }

    if (host === "skillhub.cn" || host === "www.skillhub.cn") {
      const res = await fetchImpl(target.url, {
        headers: { "User-Agent": "Skillplexity-Canary/1.0" },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (res.status === 429) {
        return { ...base, status: "rate_limited", httpStatus: 429, reason: "rate_limited" };
      }
      const body = await res.text();
      const bytes = Buffer.byteLength(body, "utf8");
      if (res.status !== 200) {
        return { ...base, status: "failed", httpStatus: res.status, reason: `skillhub_http_${res.status}`, bytes };
      }
      if (bytes < SKILLHUB_MIN_BYTES) {
        return { ...base, status: "failed", httpStatus: 200, reason: `skillhub_soft_404_small_body_${bytes}b`, bytes };
      }
      if (/skill not found|\u9875\u9762\u4e0d\u5b58\u5728|404 not found/i.test(body)) {
        return { ...base, status: "failed", httpStatus: 200, reason: "skillhub_soft_404_marker", bytes };
      }
      return { ...base, status: "ok", httpStatus: 200, reason: null, bytes };
    }

    if (host === "modelscope.cn" || host === "www.modelscope.cn") {
      const res = await fetchImpl(target.url, {
        headers: { "User-Agent": "Skillplexity-Canary/1.0" },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      if (res.status === 429) {
        return { ...base, status: "rate_limited", httpStatus: 429, reason: "rate_limited" };
      }
      const body = await res.text();
      const bytes = Buffer.byteLength(body, "utf8");
      if (res.status !== 200) {
        return { ...base, status: "failed", httpStatus: res.status, reason: `modelscope_http_${res.status}`, bytes };
      }
      if (bytes < MODELSCOPE_MIN_BYTES) {
        return { ...base, status: "failed", httpStatus: 200, reason: `modelscope_soft_404_${bytes}b`, bytes };
      }
      return { ...base, status: "ok", httpStatus: 200, reason: null, bytes };
    }

    if (host === "github.com" || host === "www.github.com") {
      const headers: Record<string, string> = { "User-Agent": "Skillplexity-Canary/1.0" };
      if (opts.githubToken) headers.Authorization = `Bearer ${opts.githubToken}`;
      const fetchGithub = async (method: "HEAD" | "GET"): Promise<Response> => {
        let curUrl = target.url;
        let lastRes: Response | null = null;
        for (let hop = 0; hop < 3; hop += 1) {
          const hopHost = new URL(curUrl).hostname.toLowerCase();
          const hopHeaders: Record<string, string> = { "User-Agent": "Skillplexity-Canary/1.0" };
          if (opts.githubToken && (hopHost === "github.com" || hopHost === "www.github.com")) {
            hopHeaders.Authorization = headers.Authorization;
          }
          lastRes = await fetchImpl(curUrl, {
            method,
            redirect: "manual",
            headers: hopHeaders,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          });
          if (lastRes.status >= 300 && lastRes.status < 400) {
            const loc = lastRes.headers.get("location");
            if (!loc) break;
            const next = new URL(loc, curUrl);
            if (next.protocol !== "https:") break;
            curUrl = next.toString();
            continue;
          }
          break;
        }
        return lastRes as Response;
      };
      let res = await fetchGithub("HEAD");
      if (res.status === 405) {
        res = await fetchGithub("GET");
      }
      const rateLimitRemaining = res.headers.get("x-ratelimit-remaining");
      const retryAfter = res.headers.get("retry-after");
      if (res.status === 429 || (res.status === 403 && (rateLimitRemaining === "0" || Boolean(retryAfter)))) {
        return { ...base, status: "rate_limited", httpStatus: res.status, reason: "github_rate_limited" };
      }
      if (res.status >= 200 && res.status < 300) {
        return { ...base, status: "ok", httpStatus: res.status, reason: null };
      }
      return { ...base, status: "failed", httpStatus: res.status, reason: `github_http_${res.status}` };
    }

    const res = await fetchImpl(target.url, {
      method: "HEAD",
      headers: { "User-Agent": "Skillplexity-Canary/1.0" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status === 429) {
      return { ...base, status: "rate_limited", httpStatus: 429, reason: "rate_limited" };
    }
    if (res.status >= 200 && res.status < 400) {
      return { ...base, status: "ok", httpStatus: res.status, reason: null };
    }
    return { ...base, status: "failed", httpStatus: res.status, reason: `http_${res.status}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ...base, status: "failed", httpStatus: null, reason: `network_error:${msg.slice(0, 80)}` };
  }
}

export async function runCanaryLinks(
  db: DatabaseSync,
  opts: {
    topN?: number;
    perPlatform?: number;
    concurrency?: number;
    minPassRate?: number;
    fetchImpl?: typeof globalThis.fetch;
    githubToken?: string;
  } = {},
): Promise<CanaryReport> {
  const minPassRate = opts.minPassRate ?? 0.95;
  const targets = selectCanaryTargets(db, { topN: opts.topN, perPlatform: opts.perPlatform });
  const results = await mapWithConcurrency(targets, opts.concurrency ?? 6, (t) =>
    probeUpstreamUrl(t, { fetchImpl: opts.fetchImpl, githubToken: opts.githubToken }),
  );

  const byPlatformMap = new Map<string, CanaryPlatformStats>();
  let totalOk = 0;
  let totalFailed = 0;
  let totalRateLimited = 0;
  let topTenFailed = 0;
  const failures: CanaryProbeResult[] = [];

  for (const r of results) {
    let bucket = byPlatformMap.get(r.platform);
    if (!bucket) {
      bucket = { checked: 0, ok: 0, failed: 0, rateLimited: 0 };
      byPlatformMap.set(r.platform, bucket);
    }
    bucket.checked += 1;
    if (r.status === "ok") {
      bucket.ok += 1;
      totalOk += 1;
    } else if (r.status === "rate_limited") {
      bucket.rateLimited += 1;
      totalRateLimited += 1;
    } else {
      bucket.failed += 1;
      totalFailed += 1;
      if (r.isTopTen) topTenFailed += 1;
      failures.push(r);
    }
  }
  const byPlatform = Object.fromEntries(byPlatformMap);

  const effectiveChecked = totalOk + totalFailed;
  const passRate = effectiveChecked > 0 ? totalOk / effectiveChecked : 0;
  const ok = results.length > 0 && effectiveChecked > 0 && passRate >= minPassRate && topTenFailed === 0;

  return {
    ok,
    totalChecked: results.length,
    totalOk,
    totalFailed,
    totalRateLimited,
    topTenFailed,
    passRate: Number(passRate.toFixed(4)),
    minPassRate,
    byPlatform,
    failures,
  };
}

function readNumArg(prefix: string, fallback: number): number {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (!hit) return fallback;
  const n = Number(hit.slice(prefix.length));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main(): Promise<void> {
  loadEnv();
  const dbArg = process.argv.find((a) => a.startsWith("--db="));
  const dbPath = dbArg ? path.resolve(dbArg.split("=")[1]) : resolveV3DbPath();
  const topN = readNumArg("--top=", 25);
  const perPlatform = readNumArg("--per-platform=", 8);
  const minPassRate = readNumArg("--min-pass-rate=", 0.95);
  const asJson = process.argv.includes("--json");

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const report = await runCanaryLinks(db, {
      topN,
      perPlatform,
      minPassRate,
      githubToken: process.env.GITHUB_TOKEN || undefined,
    });
    if (asJson) {
      console.log(JSON.stringify({ dbPath, ...report }, null, 2));
    } else {
      console.log(
        `Canary Link Check: ${report.totalOk}/${report.totalOk + report.totalFailed} passed (${(report.passRate * 100).toFixed(1)}%, rateLimited=${report.totalRateLimited}, top10Failed=${report.topTenFailed})`,
      );
      for (const [plat, st] of Object.entries(report.byPlatform)) {
        console.log(`  ${plat}: ok=${st.ok} failed=${st.failed} rateLimited=${st.rateLimited} (checked=${st.checked})`);
      }
      if (report.failures.length > 0) {
        console.log("Failures:");
        for (const f of report.failures) {
          console.log(`  [${f.platform}] ${f.objectId} (${f.name}): ${f.reason} -> ${f.url}`);
        }
      }
    }
    if (!report.ok) process.exit(1);
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error("Fatal:", err);
    process.exit(1);
  });
}
