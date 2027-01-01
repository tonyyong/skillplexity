#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { resolveV3DbPath } from "../core/db.js";
import { auditInterfaceCatalogDb } from "../core/interface-catalog.js";
import { detectSkillLanguage, hasTable } from "../core/schema-v4.js";
import {
  canonicalGithubTargetKey,
  detectInvalidFrontmatterYaml,
  resolveTrustedVersionPublishedAt,
  SKILL_CARD_SCANNER_VERSION,
} from "../core/skill-card.js";
import { isPlaceholderSkillName } from "../parser/formats/generic.js";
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
const VALID_V4_EXEC_MODES = new Set(["runnable_script", "api_or_cli_guide", "methodology_guide"]);
const VALID_V4_DATA_INPUTS = new Set(["built_in_fetcher", "requires_user_data", "hybrid", "none"]);
const VALID_V4_IMPL_QUALITIES = new Set([
  "code_implementation",
  "doc_code_mismatch",
  "stub_or_mock",
  "no_code",
  "uninspected",
]);
const VALID_V4_SECURITY_STATUSES = new Set(["clean", "suspicious", "uninspected"]);

function extractGitHubRepo(rawUrl: string, includeTargetPath: boolean): string | null {
  if (includeTargetPath) return canonicalGithubTargetKey(rawUrl);
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) return null;
    const parts = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (parts.length < 2) return null;
    return `${parts[0].toLowerCase()}/${parts[1].toLowerCase().replace(/\.git$/i, "")}`;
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
    .prepare("SELECT object_id, version_id, platform, url, author, fetched_at FROM object_sources")
    .all() as { object_id: string; version_id: string | null; platform: string; url: string; author: string; fetched_at: string | null }[];

  const ghRepoGroups = new Map<string, { object_id: string; version_id: string | null; platform: string; repo: string; count: number }>();
  const invalidUrls: Record<string, unknown>[] = [];
  const legacySkillhub: Record<string, unknown>[] = [];
  const legacyClawhub: Record<string, unknown>[] = [];
  const sourcesByObj = new Map<string, typeof allSources>();
  const sourcesByVer = new Map<string, typeof allSources>();

  for (const s of allSources) {
    let objList = sourcesByObj.get(s.object_id);
    if (!objList) {
      objList = [];
      sourcesByObj.set(s.object_id, objList);
    }
    objList.push(s);
    if (s.version_id) {
      const verList = sourcesByVer.get(s.version_id) ?? [];
      verList.push(s);
      sourcesByVer.set(s.version_id, verList);
    }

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
      const repo = extractGitHubRepo(url, !s.version_id);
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

  const v4VerCols = new Set(
    (db.prepare("PRAGMA table_info(object_versions)").all() as { name: string }[]).map((c) => c.name),
  );
  const allObjects = db
    .prepare(
      `SELECT o.object_id, o.name, o.summary, o.primary_version_id, o.language,
              v.access_tier, v.execution_mode,
              ${v4VerCols.has("data_input") ? "v.data_input" : "'none' AS data_input"},
              v.implementation_quality,
              ${v4VerCols.has("security_status") ? "v.security_status" : "'clean' AS security_status"}
       FROM objects o
       LEFT JOIN object_versions v ON v.version_id = o.primary_version_id`,
    )
    .all() as {
    object_id: string;
    name: string;
    summary: string;
    primary_version_id: string;
    language: string;
    access_tier: string;
    execution_mode: string;
    data_input: string | null;
    implementation_quality: string | null;
    security_status: string | null;
  }[];

  const invalidEnums: Record<string, unknown>[] = [];
  const missingNames: Record<string, unknown>[] = [];
  const placeholderNames: Record<string, unknown>[] = [];
  const emptySummaries: Record<string, unknown>[] = [];
  const cjkEnNames: Record<string, unknown>[] = [];
  const dupInstallLabels: Record<string, unknown>[] = [];
  const zeroInstallPrimary: Record<string, unknown>[] = [];

  for (const o of allObjects) {
    const validEnum =
      VALID_PRICINGS.has(o.access_tier) &&
      VALID_V4_EXEC_MODES.has(o.execution_mode) &&
      VALID_V4_DATA_INPUTS.has(o.data_input ?? "") &&
      VALID_V4_IMPL_QUALITIES.has(o.implementation_quality ?? "") &&
      VALID_V4_SECURITY_STATUSES.has(o.security_status ?? "");
    if (!validEnum) {
      invalidEnums.push({
        object_id: o.object_id,
        access_tier: o.access_tier,
        execution_mode: o.execution_mode,
        data_input: o.data_input,
        implementation_quality: o.implementation_quality,
        security_status: o.security_status,
      });
    }
    if (!o.name || !o.name.trim()) {
      missingNames.push({ object_id: o.object_id });
    } else if (o.security_status !== "suspicious" && isPlaceholderSkillName(o.name)) {
      placeholderNames.push({ object_id: o.object_id, name: o.name, language: o.language });
    }
    if (!o.summary || !o.summary.trim()) {
      emptySummaries.push({ object_id: o.object_id, name: o.name });
    }
    const titleLang = o.language === "en" ? detectSkillLanguage(o.name || "", "") : "en";
    if (o.language === "en" && (titleLang === "zh" || titleLang === "ja" || titleLang === "ko")) {
      cjkEnNames.push({ object_id: o.object_id, name: o.name });
    }
    const objSources = sourcesByObj.get(o.object_id) ?? [];
    const primSources = objSources.filter((s) => s.version_id === o.primary_version_id);
    const installOpts = buildSourceInstallOptions(
      primSources.map((s) => ({ platform: s.platform, url: s.url, publisher: s.author })),
      null,
      {
        allSources: objSources.map((s) => ({ platform: s.platform, url: s.url, publisher: s.author })),
      },
    );
    if (!installOpts.some((opt) => Boolean(opt.command))) {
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

  pushCheck(
    "missing_object_embedding",
    "error",
    queryRows("SELECT object_id, name FROM objects WHERE embedding IS NULL OR length(embedding) = 0"),
  );
  if (hasTable(db, "skill_aliases")) {
    pushCheck(
      "orphan_skill_aliases",
      "error",
      queryRows(`
        SELECT a.skill_id, a.object_id
        FROM skill_aliases a
        LEFT JOIN objects o ON o.object_id = a.object_id
        WHERE o.object_id IS NULL
      `),
    );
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
  pushCheck("placeholder_object_name", "warn", placeholderNames);
  if (!isPublicMetadataIndex && v4VerCols.has("clean_package_sha256")) {
    pushCheck(
      "duplicate_exact_package_entry",
      "warn",
      queryRows(`
        SELECT v.clean_package_sha256,
               length(v.skill_md) AS skill_md_len,
               count(DISTINCT v.object_id) AS cnt,
               group_concat(DISTINCT v.object_id) AS object_ids
        FROM object_versions v
        WHERE v.is_primary = 1
          AND v.clean_package_sha256 IS NOT NULL
          AND v.clean_package_sha256 != ''
          AND v.skill_md IS NOT NULL
          AND trim(v.skill_md) != ''
          AND COALESCE(v.security_status, 'clean') != 'suspicious'
        GROUP BY v.clean_package_sha256, length(v.skill_md), v.skill_md
        HAVING count(DISTINCT v.object_id) > 1
      `),
    );
  }
  pushCheck("legacy_clawhub_slug_urls", "warn", legacyClawhub);
  pushCheck("primary_zero_install_commands", "warn", zeroInstallPrimary);
  pushCheck("cjk_name_tagged_en", "warn", cjkEnNames);
  const allVersionTimestamps = db
    .prepare("SELECT object_id, version_id, version_label, published_at, root_dir FROM object_versions WHERE published_at IS NOT NULL AND trim(published_at) != ''")
    .all() as { object_id: string; version_id: string; version_label: string; published_at: string; root_dir: string }[];
  const untrustedPublishedAt: Record<string, unknown>[] = [];
  for (const v of allVersionTimestamps) {
    const verSrcs = sourcesByVer.get(v.version_id) ?? sourcesByObj.get(v.object_id) ?? [];
    if (resolveTrustedVersionPublishedAt(v.published_at, verSrcs, v.root_dir) === null) {
      untrustedPublishedAt.push({
        object_id: v.object_id,
        version_id: v.version_id,
        version_label: v.version_label,
        published_at: v.published_at,
      });
    }
  }
  pushCheck("untrusted_version_published_at", "warn", untrustedPublishedAt);
  if (!isPublicMetadataIndex) {
    const fmRows = db
      .prepare(
        `SELECT o.object_id, o.name, v.skill_md
         FROM objects o
         JOIN object_versions v ON v.version_id = o.primary_version_id
         WHERE v.skill_md IS NOT NULL AND trim(v.skill_md) != ''
           AND COALESCE(v.security_status, 'clean') != 'suspicious'
           AND COALESCE(v.implementation_quality, '') != 'stub_or_mock'`,
      )
      .all() as { object_id: string; name: string; skill_md: string }[];
    const invalidYamlSamples: Record<string, unknown>[] = [];
    for (const r of fmRows) {
      const check = detectInvalidFrontmatterYaml(r.skill_md);
      if (check.invalid) {
        invalidYamlSamples.push({ object_id: r.object_id, name: r.name, reason: check.reason });
      }
    }
    pushCheck("invalid_frontmatter_yaml", "warn", invalidYamlSamples);
    if (v4VerCols.has("pipeline_meta")) {
      pushCheck(
        "stale_static_scanner_version",
        "warn",
        queryRows(
          `SELECT o.object_id, o.name, o.primary_version_id,
                  CASE WHEN json_valid(v.pipeline_meta) THEN json_extract(v.pipeline_meta, '$.scannerVersion') ELSE NULL END AS scanner_version
           FROM objects o
           JOIN object_versions v ON v.version_id = o.primary_version_id
           WHERE v.skill_md IS NOT NULL AND trim(v.skill_md) != ''
             AND (
               NOT json_valid(v.pipeline_meta)
               OR (
                 COALESCE(json_extract(v.pipeline_meta, '$.syntheticDemo'), 0) != 1
                 AND (
                   COALESCE(json_extract(v.pipeline_meta, '$.scannerVersion'), '') != ?
                   OR json_extract(v.pipeline_meta, '$.staticReconcileIncomplete') IN (1, 'true')
                 )
                 AND NOT (
                   json_extract(v.pipeline_meta, '$.staticReconcileIncomplete') IN (1, 'true')
                   AND COALESCE(json_extract(v.pipeline_meta, '$.staticReconcilePartialVersion'), '') = ?
                   AND COALESCE(json_extract(v.pipeline_meta, '$.staticReconcileReason'), '') = 'oversized_zip_entries'
                 )
               )
             )`,
          [SKILL_CARD_SCANNER_VERSION, SKILL_CARD_SCANNER_VERSION],
        ),
      );
    }
  }

  for (const ifaceCheck of auditInterfaceCatalogDb(db)) {
    checks.push(ifaceCheck);
  }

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
