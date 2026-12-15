#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveV3DbPath } from "../core/db.js";
import { buildSourceInstallOptions } from "../../packages/cli/lib/cli.js";

export type AuditSeverity = "error" | "warn";

export interface AuditCheckResult {
  id: string;
  severity: AuditSeverity;
  count: number;
  samples: Record<string, unknown>[];
}

export interface DbAuditReport {
  ok: boolean;
  strictOk: boolean;
  totalObjects: number;
  totalVersions: number;
  totalSources: number;
  isPublicMetadataIndex: boolean;
  errorCount: number;
  warnCount: number;
  checks: AuditCheckResult[];
}

const VALID_PRICINGS = new Set(["free", "free_with_key", "freemium", "paid"]);
const VALID_CONTENT_TYPES = new Set(["tool", "knowledge", "hybrid"]);
const CJK_RE = /[\u4e00-\u9fff]/;

function extractGitHubRepo(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length < 2) return null;
    return `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
  } catch {
    return null;
  }
}

export function auditV3Db(db: DatabaseSync): DbAuditReport {
  const totalObjects = (db.prepare("SELECT count(*) AS c FROM objects").get() as { c: number }).c;
  const totalVersions = (db.prepare("SELECT count(*) AS c FROM object_versions").get() as { c: number }).c;
  const totalSources = (db.prepare("SELECT count(*) AS c FROM object_sources").get() as { c: number }).c;
  const distMeta = db
    .prepare("SELECT value FROM meta WHERE key = 'distribution_mode'")
    .get() as { value?: string } | undefined;
  const isPublicMetadataIndex = distMeta?.value === "public-metadata-index";

  const checks: AuditCheckResult[] = [];
  const pushCheck = (id: string, severity: AuditSeverity, rows: Record<string, unknown>[]): void => {
    checks.push({
      id,
      severity,
      count: rows.length,
      samples: rows.slice(0, 5),
    });
  };

  const queryRows = (sql: string, params: (string | number)[] = []): Record<string, unknown>[] =>
    db.prepare(sql).all(...params);

  pushCheck(
    "orphan_primary_version",
    "error",
    queryRows(`
      SELECT o.object_id, o.name, o.primary_version_id
      FROM objects o
      WHERE (SELECT count(*) FROM object_sources s WHERE s.object_id = o.object_id) > 0
        AND (SELECT count(*) FROM object_sources s WHERE s.object_id = o.object_id AND s.version_id = o.primary_version_id) = 0
    `),
  );

  pushCheck(
    "zero_source_objects",
    "error",
    queryRows(`
      SELECT o.object_id, o.name
      FROM objects o
      WHERE (SELECT count(*) FROM object_sources s WHERE s.object_id = o.object_id) = 0
    `),
  );

  pushCheck(
    "primary_flag_mismatch",
    "error",
    queryRows(`
      SELECT o.object_id, o.primary_version_id
      FROM objects o
      LEFT JOIN object_versions v ON v.version_id = o.primary_version_id AND v.object_id = o.object_id
      WHERE v.version_id IS NULL
         OR v.is_primary != 1
         OR EXISTS (
           SELECT 1 FROM object_versions v2
           WHERE v2.object_id = o.object_id
             AND v2.version_id != o.primary_version_id
             AND v2.is_primary != 0
         )
    `),
  );

  pushCheck(
    "multiple_primary_versions",
    "error",
    queryRows(`
      SELECT object_id, count(*) AS cnt
      FROM object_versions
      WHERE is_primary = 1
      GROUP BY object_id
      HAVING count(*) > 1
    `),
  );

  pushCheck(
    "duplicate_exact_sources",
    "error",
    queryRows(`
      SELECT object_id, version_id, platform, url, count(*) AS cnt
      FROM object_sources
      GROUP BY object_id, version_id, platform, url
      HAVING count(*) > 1
    `),
  );

  const allSources = db
    .prepare("SELECT object_id, version_id, platform, url, author FROM object_sources")
    .all() as { object_id: string; version_id: string | null; platform: string; url: string; author: string }[];

  const ghRepoGroups = new Map<string, { object_id: string; version_id: string | null; platform: string; repo: string; count: number }>();
  const invalidUrls: Record<string, unknown>[] = [];
  const legacySkillhub: Record<string, unknown>[] = [];
  const legacyClawhub: Record<string, unknown>[] = [];
  const sourcesByObj = new Map<string, typeof allSources>();

  for (const s of allSources) {
    let objList = sourcesByObj.get(s.object_id);
    if (!objList) {
      objList = [];
      sourcesByObj.set(s.object_id, objList);
    }
    objList.push(s);

    const plat = s.platform.trim().toLowerCase();
    const url = s.url || "";
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(url);
    } catch {
      parsedUrl = null;
    }
    if (
      !parsedUrl ||
      parsedUrl.protocol !== "https:" ||
      Boolean(parsedUrl.username || parsedUrl.password) ||
      /[\u0000-\u001f\u007f\s()[\]]/.test(url)
    ) {
      invalidUrls.push({ object_id: s.object_id, platform: plat, url });
    }
    if (plat === "skillhub") {
      try {
        const u = new URL(url);
        const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
        if (parts[0]?.toLowerCase() === "skills" && parts.length === 2) {
          legacySkillhub.push({ object_id: s.object_id, url });
        }
      } catch {
      }
    }
    if (plat === "clawhub" && url.toLowerCase().startsWith("https://clawhub.ai/skills/")) {
      legacyClawhub.push({ object_id: s.object_id, url });
    }
    if (plat === "github" || plat === "agentskill" || plat === "skillssh" || plat === "skillsmp") {
      const repo = extractGitHubRepo(url);
      if (repo) {
        const key = `${s.object_id}|${s.version_id ?? ""}|${plat}|${repo}`;
        const cur = ghRepoGroups.get(key);
        if (cur) cur.count += 1;
        else ghRepoGroups.set(key, { object_id: s.object_id, version_id: s.version_id, platform: plat, repo, count: 1 });
      }
    }
  }

  pushCheck(
    "duplicate_github_repo_sources",
    "error",
    [...ghRepoGroups.values()].filter((g) => g.count > 1),
  );

  pushCheck(
    "source_count_drift",
    "error",
    queryRows(`
      SELECT o.object_id, o.source_count,
             (SELECT count(DISTINCT lower(s.platform) || '|' || s.url) FROM object_sources s WHERE s.object_id = o.object_id) AS actual
      FROM objects o
      WHERE o.source_count != (SELECT count(DISTINCT lower(s.platform) || '|' || s.url) FROM object_sources s WHERE s.object_id = o.object_id)
    `),
  );

  pushCheck(
    "version_count_drift",
    "error",
    queryRows(`
      SELECT o.object_id, o.version_count,
             (SELECT count(*) FROM object_versions v WHERE v.object_id = o.object_id) AS actual
      FROM objects o
      WHERE o.version_count != (SELECT count(*) FROM object_versions v WHERE v.object_id = o.object_id)
    `),
  );

  pushCheck("invalid_source_urls", "error", invalidUrls);
  pushCheck("legacy_skillhub_two_segment", "error", legacySkillhub);

  const allObjects = db
    .prepare("SELECT object_id, name, summary, primary_version_id, language, access_pricing, content_type FROM objects")
    .all() as {
    object_id: string;
    name: string;
    summary: string;
    primary_version_id: string;
    language: string;
    access_pricing: string;
    content_type: string;
  }[];

  const invalidEnums: Record<string, unknown>[] = [];
  const missingNames: Record<string, unknown>[] = [];
  const emptySummaries: Record<string, unknown>[] = [];
  const cjkEnNames: Record<string, unknown>[] = [];
  const dupInstallLabels: Record<string, unknown>[] = [];
  const zeroInstallPrimary: Record<string, unknown>[] = [];

  for (const o of allObjects) {
    if (!VALID_PRICINGS.has(o.access_pricing) || !VALID_CONTENT_TYPES.has(o.content_type)) {
      invalidEnums.push({ object_id: o.object_id, access_pricing: o.access_pricing, content_type: o.content_type });
    }
    if (!o.name || !o.name.trim()) {
      missingNames.push({ object_id: o.object_id });
    }
    if (!o.summary || !o.summary.trim()) {
      emptySummaries.push({ object_id: o.object_id, name: o.name });
    }
    if (o.language === "en" && CJK_RE.test(o.name || "")) {
      cjkEnNames.push({ object_id: o.object_id, name: o.name });
    }
    const primSources = (sourcesByObj.get(o.object_id) ?? []).filter((s) => s.version_id === o.primary_version_id);
    const installOpts = buildSourceInstallOptions(
      primSources.map((s) => ({ platform: s.platform, url: s.url, publisher: s.author })),
      null,
    );
    if (installOpts.length === 0) {
      zeroInstallPrimary.push({ object_id: o.object_id, name: o.name, urls: primSources.map((s) => s.url) });
    }
    const labelCounts = new Map<string, number>();
    for (const opt of installOpts) {
      labelCounts.set(opt.label, (labelCounts.get(opt.label) ?? 0) + 1);
    }
    const dups = [...labelCounts.entries()].filter(([, cnt]) => cnt > 1);
    if (dups.length > 0) {
      dupInstallLabels.push({ object_id: o.object_id, name: o.name, duplicates: dups });
    }
  }

  pushCheck("invalid_taxonomy_enums", "error", invalidEnums);
  pushCheck("missing_object_name", "error", missingNames);
  if (!isPublicMetadataIndex) {
    pushCheck(
      "missing_primary_skill_md",
      "error",
      queryRows(`
        SELECT o.object_id, o.name
        FROM objects o
        JOIN object_versions v ON v.version_id = o.primary_version_id
        WHERE v.skill_md IS NULL OR trim(v.skill_md) = ''
      `),
    );
  }
  pushCheck("duplicate_install_tab_labels", "error", dupInstallLabels);

  pushCheck("empty_summary", "warn", emptySummaries);
  pushCheck("legacy_clawhub_slug_urls", "warn", legacyClawhub);
  pushCheck("primary_zero_install_commands", "warn", zeroInstallPrimary);
  pushCheck("cjk_name_tagged_en", "warn", cjkEnNames);

  const errorCount = checks.filter((c) => c.severity === "error" && c.count > 0).length;
  const warnCount = checks.filter((c) => c.severity === "warn" && c.count > 0).length;

  return {
    ok: errorCount === 0,
    strictOk: errorCount === 0 && warnCount === 0,
    totalObjects,
    totalVersions,
    totalSources,
    isPublicMetadataIndex,
    errorCount,
    warnCount,
    checks,
  };
}

function main(): void {
  const dbArg = process.argv.find((a) => a.startsWith("--db="));
  const dbPath = dbArg ? path.resolve(dbArg.split("=")[1]) : resolveV3DbPath();
  const asJson = process.argv.includes("--json");
  const strict = process.argv.includes("--strict");

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const report = auditV3Db(db);
    if (asJson) {
      console.log(JSON.stringify({ dbPath, ...report }, null, 2));
    } else {
      console.log(
        `DB Audit: ${dbPath} (${report.totalObjects} objects, ${report.totalVersions} versions, ${report.totalSources} sources)`,
      );
      for (const c of report.checks) {
        const icon = c.count === 0 ? "PASS" : c.severity === "error" ? "FAIL" : "WARN";
        console.log(`  [${icon}] ${c.id}: ${c.count}`);
        if (c.count > 0 && c.samples.length > 0) {
          console.log(`         sample: ${JSON.stringify(c.samples[0])}`);
        }
      }
      console.log(
        `Summary: ${report.ok ? "OK" : "FAILED"} (errors=${report.errorCount}, warnings=${report.warnCount})`,
      );
    }
    const passed = strict ? report.strictOk : report.ok;
    if (!passed) process.exit(1);
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
