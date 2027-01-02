#!/usr/bin/env tsx
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { resolveV3DbPath } from "../core/db.js";
import { loadEnv } from "../core/env.js";
import { GeminiV3Client } from "../core/gemini-client.js";
import {
  clearSearchWarmupStamp,
  hasSearchWarmupSnapshot,
  invalidateSearchWarmupSnapshot,
  removeSearchWarmupSnapshotFile,
  writeSearchWarmupSnapshot,
} from "../core/search-warmup.js";
import {
  auditInterfaceCatalogDb,
  buildDeterministicLinkIndex,
  clearPendingInterfaceRelinkIds,
  deterministicLinkSkillInterfaces,
  embedInterfacesInDb,
  linkNewInterfacesAcrossCorpus,
  loadInterfacesCatalogConfig,
  recomputeLinkedSkillCounts,
  recomputeSkillDependenciesInDb,
  syncInterfacesCatalogToDb,
} from "../core/interface-catalog.js";
import {
  initV4Schema,
  parseStringArray,
  parseV4Credentials,
  upsertV4FtsRow,
} from "../core/schema-v4.js";
import { filterUserFacingConfigEnvVars, normalizeDataProviders } from "../core/skill-card.js";

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

export function syncInterfacesAndRecompute(opts: {
  dbPath?: string;
  configPath?: string;
  linksFromDbPath?: string;
  relinkMissing?: boolean;
  relinkInterfaceIds?: readonly string[];
  pruneRemoved?: boolean;
}): {
  upserted: number;
  removed: number;
  importedLinks: number;
  deterministicLinked: number;
  rollup: ReturnType<typeof recomputeSkillDependenciesInDb>;
  auditErrors: number;
  warmupInvalidated: boolean;
} {
  const dbPath = path.resolve(opts.dbPath || resolveV3DbPath());
  const resolvedConfigPath = opts.configPath ? path.resolve(opts.configPath) : null;
  const cfg = resolvedConfigPath ? loadInterfacesCatalogConfig(resolvedConfigPath) : null;

  const db = new DatabaseSync(dbPath);
  try {
    const schemaBefore =
      (db.prepare("PRAGMA schema_version").get() as { schema_version?: number } | undefined)?.schema_version ?? 0;
    initV4Schema(db);
    const schemaAfter =
      (db.prepare("PRAGMA schema_version").get() as { schema_version?: number } | undefined)?.schema_version ?? 0;
    const schemaChanged = schemaAfter !== schemaBefore;
    if (schemaChanged) {
      invalidateSearchWarmupSnapshot(db, dbPath);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      let upserted = 0;
      let removed = 0;
      const newlyAddedInterfaceIds: string[] = [];
      if (cfg) {
        const beforeIds = new Set(
          (db.prepare("SELECT interface_id FROM interfaces").all() as { interface_id: string }[]).map(
            (r) => r.interface_id,
          ),
        );
        const synced = syncInterfacesCatalogToDb(db, cfg.interfaces, {
          generatedAt: cfg.generated_at,
          pruneRemoved: opts.pruneRemoved ?? true,
        });
        upserted = synced.upserted;
        removed = synced.removed;
        for (const r of db.prepare("SELECT interface_id FROM interfaces").all() as { interface_id: string }[]) {
          if (!beforeIds.has(r.interface_id)) {
            newlyAddedInterfaceIds.push(r.interface_id);
          }
        }
      }

      let importedLinks = 0;
      if (opts.linksFromDbPath && fs.existsSync(opts.linksFromDbPath)) {
        const srcDb = new DatabaseSync(path.resolve(opts.linksFromDbPath), { readOnly: true });
        try {
          const validVersions = new Set(
            (db.prepare("SELECT version_id FROM object_versions").all() as { version_id: string }[]).map(
              (r) => r.version_id,
            ),
          );
          const validIfaces = new Set(
            (db.prepare("SELECT interface_id FROM interfaces").all() as { interface_id: string }[]).map(
              (r) => r.interface_id,
            ),
          );
          const srcLinks = srcDb
            .prepare("SELECT version_id, interface_id, requirement, observed_version FROM object_version_interfaces")
            .all() as {
            version_id: string;
            interface_id: string;
            requirement: string;
            observed_version: string | null;
          }[];
          const ins = db.prepare(
            `INSERT INTO object_version_interfaces (version_id, interface_id, requirement, observed_version)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(version_id, interface_id) DO UPDATE SET
               requirement = excluded.requirement,
               observed_version = excluded.observed_version`,
          );
          for (const l of srcLinks) {
            if (!validVersions.has(l.version_id) || !validIfaces.has(l.interface_id)) continue;
            ins.run(
              l.version_id,
              l.interface_id,
              l.requirement === "optional" ? "optional" : "required",
              l.observed_version,
            );
            importedLinks += 1;
          }
        } finally {
          srcDb.close();
        }
      }

      let deterministicLinked = 0;
      if (opts.relinkMissing) {
        const linkIndex = buildDeterministicLinkIndex(db);
        const unlinked = db
          .prepare(
            `SELECT v.version_id, v.outbound_hosts, v.config_env_vars, v.credentials,
                    v.package_dependencies, v.external_dependencies, v.skill_md
             FROM object_versions v
             LEFT JOIN object_version_interfaces l ON l.version_id = v.version_id
             WHERE l.version_id IS NULL`,
          )
          .all() as {
          version_id: string;
          outbound_hosts: string;
          config_env_vars: string;
          credentials: string;
          package_dependencies: string;
          external_dependencies: string;
          skill_md: string;
        }[];
        for (const row of unlinked) {
          let pipPackages: string[] = [];
          let npmPackages: string[] = [];
          try {
            const pd = JSON.parse(row.package_dependencies || "{}") as { pip?: unknown; npm?: unknown };
            pipPackages = Array.isArray(pd.pip) ? pd.pip.filter((x): x is string => typeof x === "string") : [];
            npmPackages = Array.isArray(pd.npm) ? pd.npm.filter((x): x is string => typeof x === "string") : [];
          } catch {
          }
          let mcpNames: string[] = [];
          try {
            const ed = JSON.parse(row.external_dependencies || "{}") as { mcps?: unknown };
            mcpNames = Array.isArray(ed.mcps) ? ed.mcps.filter((x): x is string => typeof x === "string") : [];
          } catch {
          }
          const linked = deterministicLinkSkillInterfaces(
            db,
            row.version_id,
            {
              outboundHosts: parseStringArray(row.outbound_hosts),
              configEnvVars: parseStringArray(row.config_env_vars),
              credentialEnvVars: parseV4Credentials(row.credentials)
                .map((c) => c.envVar)
                .filter((x): x is string => Boolean(x)),
              pipPackages,
              npmPackages,
              mcpNames,
              skillMd: row.skill_md,
            },
            linkIndex,
          );
          if (linked.length > 0) deterministicLinked += 1;
        }
      }

      const additiveRelinkIds = [
        ...new Set([
          ...(opts.relinkInterfaceIds ?? []).map((id) => id.trim()).filter(Boolean),
          ...(opts.relinkMissing ? newlyAddedInterfaceIds : []),
        ]),
      ];
      if (additiveRelinkIds.length > 0) {
        const postLink = linkNewInterfacesAcrossCorpus(db, additiveRelinkIds, { skipRollup: true });
        deterministicLinked += postLink.linkedVersions;
        clearPendingInterfaceRelinkIds(db, additiveRelinkIds);
      }

      const rollup = recomputeSkillDependenciesInDb(db);
      recomputeLinkedSkillCounts(db);

      const anyVersionMutated =
        rollup.tierUpdated > 0 ||
        rollup.providersUpdated > 0 ||
        rollup.marketsUpdated > 0 ||
        rollup.credentialsUpdated > 0 ||
        rollup.liveTradingUpdated > 0 ||
        rollup.warningsUpdated > 0;

      if (rollup.providersUpdated > 0 || rollup.credentialsUpdated > 0) {
        const primRows = db
          .prepare(
            `SELECT o.object_id, o.name, o.summary, v.capabilities, v.expected_input,
                    v.credentials, v.config_env_vars, v.data_providers, v.skill_md
             FROM objects o
             JOIN object_versions v ON v.version_id = o.primary_version_id
             WHERE EXISTS (SELECT 1 FROM object_version_interfaces l WHERE l.version_id = v.version_id)`,
          )
          .all() as {
          object_id: string;
          name: string;
          summary: string;
          capabilities: string;
          expected_input: string;
          credentials: string;
          config_env_vars: string;
          data_providers: string;
          skill_md: string;
        }[];
        for (const r of primRows) {
          const envVars = [
            ...new Set([
              ...parseV4Credentials(r.credentials)
                .map((c) => c.envVar)
                .filter((x): x is string => Boolean(x)),
              ...filterUserFacingConfigEnvVars(parseStringArray(r.config_env_vars)),
            ]),
          ];
          upsertV4FtsRow(db, {
            objectId: r.object_id,
            name: r.name,
            summary: r.summary,
            capabilities: parseStringArray(r.capabilities),
            expectedInput: r.expected_input,
            envVars,
            dataProviders: normalizeDataProviders(parseStringArray(r.data_providers)),
            skillMd: r.skill_md,
          });
        }
      }

      const checks = auditInterfaceCatalogDb(db);
      const auditErrors = checks.filter((c) => c.severity === "error" && c.count > 0).length;
      if (auditErrors > 0) {
        const bad = checks
          .filter((c) => c.severity === "error" && c.count > 0)
          .map((c) => `${c.id}=${c.count}`)
          .join(", ");
        throw new Error(`Interface catalog audit failed: ${bad}`);
      }

      const warmupInvalidated =
        schemaChanged || anyVersionMutated || removed > 0 || importedLinks > 0 || deterministicLinked > 0;
      if (warmupInvalidated) {
        clearSearchWarmupStamp(db);
      }
      db.exec("COMMIT");
      if (warmupInvalidated) {
        removeSearchWarmupSnapshotFile(dbPath);
      }
      return { upserted, removed, importedLinks, deterministicLinked, rollup, auditErrors, warmupInvalidated };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  loadEnv();
  const dbPath = readArg("--db");
  const relinkIdsRaw = readArg("--relink-ids");
  const relinkInterfaceIds = relinkIdsRaw
    ? relinkIdsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const res = syncInterfacesAndRecompute({
    dbPath,
    configPath: readArg("--config"),
    linksFromDbPath: readArg("--links-db"),
    relinkMissing: process.argv.includes("--relink-missing"),
    relinkInterfaceIds,
    pruneRemoved: !process.argv.includes("--no-prune"),
  });
  const resolvedDb = path.resolve(dbPath || resolveV3DbPath());
  let warmupRebuilt: { docsCount: number; bytes: number } | undefined;
  {
    const db = new DatabaseSync(resolvedDb);
    try {
      if (res.warmupInvalidated || !hasSearchWarmupSnapshot(db, resolvedDb)) {
        const written = await writeSearchWarmupSnapshot(db, resolvedDb);
        if (written) {
          warmupRebuilt = { docsCount: written.docsCount, bytes: written.bytes };
        }
      }
    } finally {
      db.close();
    }
  }
  let embedStats: { total: number; embedded: number; skipped: number } | undefined;
  if (process.argv.includes("--embed")) {
    const client = new GeminiV3Client({ timeoutMs: 45_000 });
    const db = new DatabaseSync(resolvedDb);
    try {
      embedStats = await embedInterfacesInDb(db, client, {
        force: process.argv.includes("--force-embed"),
      });
    } finally {
      db.close();
    }
  }
  console.log(
    JSON.stringify(
      {
        ...res,
        ...(embedStats ? { embeddings: embedStats } : {}),
        ...(warmupRebuilt ? { warmupRebuilt } : {}),
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
