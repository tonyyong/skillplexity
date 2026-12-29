# Daily Ingestion & Incremental Refresh Pipeline

Skillplexity maintains corpus freshness via an idempotent 5-step pipeline orchestrated by `src/pipeline/daily-refresh.ts` (`npm run refresh`).

---

## 1. End-to-End Stage Flow

```mermaid
flowchart LR
  S1["1. Incremental Crawl (8 active stages -> crawl-staging.db)"]
  S2["2. Package Extraction & Missing-File Audit"]
  S3["3. 2-Step Identity & Version Resolution"]
  S4["4. Single-Pass v4 (daily-refresh.ts)"]
  S5["5. Atomic SQLite UPSERT -> Structured Report"]

  S1 --> S2 --> S3 --> S4 --> S5
```

### Step 1 — Parallel Discovery & Enrichment Crawl (`src/pipeline/daily-crawl.ts`)

Runs the eight active crawler and enrichment stages against the local staging database (`data/corpus/crawl-staging.db`, keeping production `skills-v3.db` completely isolated until admission), driven by the multilingual corpus- and ontology-mined query catalog (`data/curation/discovery-queries.json`) and relevance filter (`data/curation/relevance-seeds.json`, covering EN, ZH, JA, KO, ES, and FR). All six `crawl-*` discovery stages run **in parallel** using incremental SQLite `BEGIN IMMEDIATE` merge-upserts (`mergeUpsertSkills` with `busy_timeout = 15000`, preserving existing package metadata and merging cross-platform provenance), followed by concurrent `refresh-metadata` (`REFRESH_CONCURRENCY=6` with per-run GitHub repo caching) and `backfill-packages` (`BACKFILL_CONCURRENCY=4`) (pass `--serial` to `daily-crawl.ts` to force sequential execution):

1. `crawl-skillhub` — Multi-category SkillHub sweep (`pageSize=100` across `professional`, `data-analysis`, `pay-skill`, `business-ops`, `life-service`, `education`, `ai-agent`, `knowledge-management`) plus full-site server-side `?keyword=` search; uses `latestVersion.createdAt` so download counter ticks do not pollute `last_updated`
2. `crawl-clawhub` — Cursor-paginated `/api/v1/skills?category=finance&sort=downloads` walk plus expanded bilingual `/api/v1/search` queries (`nonSuspiciousOnly=true`); deduplicates by `(ownerHandle, slug)` and passes `ownerHandle` across discovery, metadata refresh, and package backfill so multi-publisher slugs resolve cleanly without `409` collisions
3. `crawl-investment` — Multi-page 6-language GitHub Code Search (`per_page=100`, configurable via `GITHUB_MAX_PAGES`) plus GitHub topic repository discovery (`topic:agent-skills`, `topic:claude-skills`) with recursive Git Tree `SKILL.md` resolution
4. `crawl-modelscope` — ModelScope Skills Center (`PUT /api/v1/dolphin/skills`) bilingual keyword search with configurable per-author cap (`MODELSCOPE_MAX_PER_AUTHOR`), recursive file tree inspection, and local package zip assembly
5. `crawl-skillssh` — `robots.txt`-compliant `skills.sh` sitemap enumeration (`sitemap-skills-*.xml`), slug filtering, and direct GitHub `SKILL.md` resolution (attributed to `skillssh`)
6. `crawl-agentskill` — `agentskill.sh` (`category=finance-accounting` + keyword search) with direct GitHub `SKILL.md` resolution (attributed to `agentskill`)
7. `refresh-metadata` — Refreshes stars, forks, downloads, and upstream timestamps while opening `skills-v3.db` read-only (`SKILLS_DB_PATH`) to skip previously excluded records from `excluded_fingerprints` and `data/opt-out-sources.json` (bypassed with `--force`)
8. `backfill-packages` — Fetches upstream package metadata and file manifests concurrently (`BACKFILL_CONCURRENCY=4`), opening `skills-v3.db` read-only to skip already-excluded records (`excluded_fingerprints` and `data/opt-out-sources.json`, bypassed with `--force`), with streaming 20 MB early-abort (no 45s waits on chunked oversized repos), a per-run LRU archive cache deduplicating shared GitHub monorepo ZIP downloads, SHA-aware staleness checks (skipping unchanged 40-char GitHub `blob`/`tree` commit SHAs and ignoring GitHub star/fork `updated_at` bumps while preserving `pushed_at`/release and non-GitHub freshness updates), and a GitHub single-directory Contents API fallback (`fetchMethod: "github-subdir"`) when a monorepo ZIP exceeds 20 MB compressed, 5,000 entries, or 100 MB decompressed; records explicit `completeness` (`complete` / `partial` / `content-only`), `incompleteReason`, and `omittedFileCount` in staging metadata (`completeness === "complete"` is checked by the pre-LLM pure-MCP wrapper guard in `daily-refresh.ts`; Single-Pass 1 MB extraction uses `packageSource` and full-ZIP static inspection)

> Note: `crawl-skillsmp` is retired from the default DAG because the upstream `/api/skills` listing endpoint returns `403`. Historical SkillsMP records remain supported in the schema and backfill adapter.

### Step 2 — Filtering Opt-Outs & Synthesizing New Candidates

* Any candidate whose `cleanPackageSha256`, `skillMdSha256`, `objectId`, or canonical `sourceUrl` matches `excluded_fingerprints` or `data/opt-out-sources.json` is skipped immediately.
* Newly crawled staging records are wrapped cleanly via `synthesizeSkillObject()` so zero newly discovered skills are dropped between staging and production.

### Step 3 — 2-Step Identity & Version Resolution (`src/core/version-resolver.ts`)

* **Deterministic Pass (0 API calls)**: Matches against existing `skills-v3.db` objects by `sourceKey`, `cleanPackageSha256`, `skillMdSha256` (guarded against distinct non-generic skill directory slugs with `authorFilePathJaccard < 0.2`), or normalized `upstreamUrl`. Matched objects refresh downloads, installs, stars, aliases, sources (coalescing same-repo GitHub-hosted sources via shared `extractGitHubRepoKey()` / `compareGitHubSourcePriority()` and SkillHub namespace aliases to prevent daily duplicate source churn), and authoritatively reconcile trusted upstream `published_at`/`last_updated` (`resolveTrustedSkillPublishedAt()` / `resolveTrustedVersionPublishedAt()` — registry release dates or dedicated single-skill GitHub `latestReleaseAt`/`pushedAt`, overwriting stale mirror/crawl dates and clearing untrusted monorepo/mirror-only dates with zero LLM calls). Permanently undeliverable staging entries whose sources have all exhausted `DEFAULT_MAX_ATTEMPTS` without delivering a package (`isUndeliverableStagingSkill()`) are skipped cleanly rather than stuck in daily `retryLater` loops. Legacy-named persisted package ZIPs (without a `-<sha12>` filename suffix) are fully decompressed and re-hashed only once: `hasPersistedPackage()` records successful verifications in `package-verify-cache.json` under `SKILLPLEXITY_RUNTIME_DIR` (default `data/runtime/`), keyed by path, size, mtime, root directory, and expected package/SKILL.md hashes, so later `backfill-packages` and `daily-refresh` runs skip unchanged archives while any modification or hash change forces re-verification. `backfillPackages()` also groups shared GitHub archive URLs consecutively in its work queue (`createCachedDownloader` LRU `32` entries / `120 MB`) to maximize monorepo zip cache hits.
* **Cross-Platform Lineage Pass**: Recalls candidate siblings via shared non-boilerplate file SHA-256, non-generic `frontmatter.name`, or embedding cosine `>= 0.92` with file-tree overlap, then calls `gemini-decision-2` (`same_skill_lineage >= 0.92`).
* When a new version attaches to an existing object, `comparePrimaryVersion()` re-elects the primary version (`non-mirror source priority > non-installed-copy priority > valid semver > lineage hint > author file count > weighted popularity (clean-source stars * 5 + downloads) > published_at`, a strict total order shared across `daily-refresh.ts` and `repair-sources.ts` via `classifyVersionProvenance()`) and keeps all historical versions' `skill_md` intact. Repo-anchored benchmark/aggregator mirrors, structural archive/mirror paths (`STRUCTURAL_MIRROR_PATH_RE`), and foreign-author `<author>__<slug>` scraped mirror segments (`hasForeignAuthorDunderSegment()`) contribute `0` stars and cannot override non-mirror sources (`repairV3Sources()` also demotes mirror primaries when an authoritative non-mirror version exists, tracking `mirrorPrimariesDemoted`), and workspace installed-copy directories (`/.agents/skills/`, `/.claude/skills/`, etc.) rank behind canonical publisher listings when both exist while remaining installable as sole sources. Raw archive pre-strip security escalations are evaluated across every bound archive (including all merged legacy skills and same-hash siblings) via `readPreStripEvidenceFromZip()` (which reconciles Central Directory and Local File Headers including entry multiplicity, compression methods, and encryption flags via `streamingUnzipBounded`, inflates `node_modules` script entries, verifies all companion entry payloads/CRC-32 via native `node:zlib`, and caches results per `(resolvedZip, normalized rootDir)` per run) for matched versions (`status === "suspicious"` for non-suspicious versions, or `status === "incomplete"` / unreadable archives for previously `"clean"` versions) and persisted atomically in SQLite independently of LLM extraction with a monotonic `suspicious > uninspected > clean` ratchet for the same kept-file digest, so security changes inside stripped paths or corrupt archives cannot be masked by extraction failures, competing candidates, or daily re-extraction loops.

### Step 4 — Classification, IO Extraction & Embedding (Clean-Slate v4 Single-Pass 1 MB)

> **Unified Clean-Slate v4 pipeline**: `daily-refresh.ts` (`npm run refresh`), `repair-sources.ts`, `takedown.ts`, `audit-db.ts`, and `export-public-db.ts` all operate natively and exclusively on the Clean-Slate v4 (`v4-clean`) schema. All crawlers and `findSkillMdPath` enforce a Markdown-only entry gate (`isMarkdownEntryPath`) so raw source code files cannot enter as standalone skills, and `daily-refresh.ts` defers candidates with missing or unreadable ZIP archives (`retryLater`) rather than admitting metadata-only snippets. For the exact input/output contracts of the static scanner and every offline/online model call, see [`ai-pipeline-and-models.md`](./ai-pipeline-and-models.md).

For every new or modified skill version processed by the Clean-Slate v4 Single-Pass pipeline (`src/pipeline/daily-refresh.ts`):

1. **Stage 0 — Full-ZIP Static Scanner, Deterministic Language & 1 MB Packer (0 API calls)**: `extractStaticFacts()` inspects all bundled scripts and docs for `scripts_count` (excluding non-logic boilerplate `handler.py`/`install.sh` while retaining dependency extraction), manifests, `pip`/`npm`/OS requirements (filtering test/fixture files, local `.py` modules/repo roots, and respecting Python manifests), `outbound_hosts` (excluding loopback, RFC 2606 TLDs, and placeholder domains), `data_providers`, secret vs. user-facing `config_env_vars` (`filterUserFacingConfigEnvVars`), `external_dependencies` (extracting `mcp__<server>__<tool>` and excluding `clawhub` from runtime `cliTools`), paywall gates, full-package security signals (`detectStaticSecurityEvidence()`), and full-script CLI/IO clues (`extractStaticIoClues()`). `repairCorruptedSkillName()` strips decorative banner wrappers (`=== ... ===`), and `detectSkillLanguage()` deterministically classifies `objects.language`. `packFullPackageForLlm()` emits 100% verbatim files for `<= 1 MB` packages (~97.5%) and 5-tier output-relevance sampled packages for `> 1 MB` monorepos.
2. **Stage 1 — Single-Pass Full-Package Extraction (`glm-5.3-flash` Low default, `thinking: disabled`, `temperature: 0`, 1M window; or `--provider gemini` fallback, `v4-singlepass@2.7`)**: Pre-LLM guard excludes any object lacking a Markdown entry file whose sources point strictly to raw source-code files (`non_markdown_source_code_file` in `excluded_fingerprints`). Before calling the LLM, `daily-refresh.ts` loads the canonical `interfaces` table directly from SQLite (or syncs an explicitly configured local JSON/JSONL file via `INTERFACES_CONFIG_PATH`), incrementally embeds any new or modified interfaces via `gemini-embedding-2` (`embedInterfacesInDb`), and runs zero-LLM deterministic candidate recall (`recallInterfaceCandidates`) to inject up to 12 `Candidate Catalog Interfaces:` hints into `<static_audit>`. In **1 LLM call**, Single-Pass emits all 24 JSON keys (admission, MECE classification, `credentialRequirement` × `serviceTier` -> locked 6-cell `access_tier`, `security_status` + `security_note`, `implementation_quality` + `doc_code_drift_note` incl. `scripts_count === 0` missing-script `doc_code_mismatch`, `mutation_scope`, `live_trading`, 9 `markets` incl. `OTHER`, 10 `asset_classes`, tightened `INVESTMENT_PHILOSOPHY_TAXONOMY`, canonical English `summary`, `expected_input`, optional `expected_output`, `capabilities`, `limitations`, `credentials`, `quick_start_hints`, `linkedInterfaces`, and `unmatchedInterfaces`), followed by deterministic post-LLM guardrails (`normalizeSinglePassResult()`) and bidirectional interface dependency rollup (`applyInterfaceDependencyRollup()` — updating `access_tier`, `data_providers`, `credentials`, `markets` upper-bound clamp, `live_trading` methodology clamp, and `warnings` BEFORE writing FTS5 and computing embeddings). Non-primary versions set `analysis_scope = secondaryScriptsCount > 0 ? "static_scripts_only" : "doc_only"`. Unmatched new interface clues, cross-table conflicts, and post-reconciliation interface state deltas (`delta`: `beforeCount`, `afterCount`, `addedCount`/`addedIds` [up to `20`], `removedCount`/`removedIds` [up to `20`], `statusChangedCount`/`statusChanges` [up to `30`] for `verificationStatus`/`accessTier`/`officialStatus`, and `linkedSkillChangesCount`/`netLinkedSkillDelta`/`topLinkedSkillDeltas` [up to `15`]) are recorded in `update_reports.interfaces` (both normal and zero-candidate runs) and summarized to stdout (`[daily-v4] Interfaces delta: ...`, displaying up to `10` status changes and `8` link deltas) without auto-inserting unverified entries into `interfaces`. Rejected skills are logged into `excluded_fingerprints`.
3. **Stage 2 — Embedding & Popularity Aggregation (`gemini-embedding-2` + `computeObjectStars()`)**: Generates an L2-normalized 768-dim Int8 vector (`772` bytes: 4-byte Float32 scale + 768 Int8 dims) over the deduplicated structured header + structure-preserving `distillSkillMd(skill_md, 5000)`, and computes non-double-counted `objects.stars` (GitHub-hosted `MAX(stars)` first, platform-native fallback). `skill-card@1` JSON and single-channel Mini Skill Card Markdown are projected dynamically at read time from canonical columns rather than cached as duplicate DB blobs.

### Step 5 — Safe Storage Commit & Structured Reporting

1. **Optional Self-Hosted Object Storage Sync**: If a self-hosting operator explicitly sets `SKILL_PACKAGES_BUCKET` with valid remote object-storage credentials, staging artifacts are batch-uploaded per checkpoint chunk (up to 100 files and bounded by command-line length per invocation) before committing SQLite rows. If a chunk upload fails, the SQLite batch transaction is not committed so the next run cleanly retries; any earlier uploaded chunks remain idempotently overwritten on retry. By default (`SKILL_PACKAGES_BUCKET` unset), the pipeline operates purely against local SQLite.
2. **True SQLite UPSERT (Incremental Batched Checkpoints)**: Processes candidates in incremental batches (`REFRESH_BATCH_SIZE=100`, `REFRESH_DECIDE_CONCURRENCY=4`, capped at `6`), defaulting to `glm-5.3-flash` Low with automatic `code 1301` fallback to `gemini-3.5-flash-lite`, isolating individual safety blocks into `excluded_fingerprints` without aborting the run, and committing `objects`, `object_versions`, `object_sources`, `objects_fts`, and `excluded_fingerprints` per batch via `BEGIN IMMEDIATE` + `ON CONFLICT DO UPDATE` so interrupted runs resume cleanly with zero wasted calls.
3. **Structured Update Report**: Writes a timestamped JSON report (`YYYY-MM-DDTHH-mm-ss-SSSZ`, `pipeline: "daily-refresh-v4"`) to `update_reports` (surfaced at `#/updates` and `GET /update-reports`), reporting visible catalog totals (`corpusBefore`, `corpusAfter`, `netDelta`, excluding `suspicious` and `stub_or_mock`), full-report diagnostics (`rawCorpusAfter`, `hiddenCount` across both active and no-candidate runs), settled-primary `newCount`/`updatedCount` additions, and `summary.purged` for gate-rejected candidates while keeping `deleted` / `deletedCount` at `0` unless existing catalog objects are explicitly removed. Historical reports recorded prior to the visible-count definition preserve their stored snapshot counts.

> Hosting deployment is intentionally decoupled from `daily-refresh.ts` so the open-source pipeline contains zero hardcoded cloud project IDs or deployment targets. See [`deployment.md`](./deployment.md) for self-hosting instructions.

---

## 2. CLI Usage

```bash
# Download the latest published public metadata-only SQLite snapshot (--url, --out, SKILLS_DB_RELEASE_URL)
npm run download-db

# Run the standalone crawl + metadata + package staging pipeline (--limit, --resume, --from=<stage>, --serial)
npm run crawl

# Full incremental refresh (crawl -> resolve -> classify -> index -> report; --skip-crawl, --provider <glm|gemini>)
npm run refresh

# Re-process local staging DB without hitting upstream crawl APIs
npm run refresh -- --skip-crawl

# Run a single crawler stage subset
npx tsx src/pipeline/daily-crawl.ts --only=crawl-skillhub,refresh-metadata

# Permanently remove a skill (author takedown / opt-out; alias: --url, default --reason "author-opt-out") and block re-ingestion
npm run takedown -- --id obj:0123456789abcdef --reason "author-opt-out"

# Repair legacy upstream URLs, cross-platform author attribution, exact duplicate objects, mirror primaries, and verify GitHub commit pins
npx tsx src/pipeline/repair-sources.ts --dry-run
npx tsx src/pipeline/repair-sources.ts --resolve-skillhub --resolve-clawhub --pin-github
# Zero-LLM versioned static fact reconciliation (backfills data_providers, outbound_hosts, repaired names, and 24 KB objects_fts for stale scanner versions; skips immutable oversized_zip_entries at current scannerVersion and db_metadata_only rows without requiring a local ZIP; add --retry-incomplete to recheck oversized zips or --force-static to rescan all)
npx tsx src/pipeline/repair-sources.ts --reconcile-static

# Search quality & latency benchmark runner (default --mode=fts requires zero API keys; supports --db, --queries, --mode=fts|hybrid, --split=all|eval|tuning, --limit=10, --json)
npm run bench:search -- --db=data/demo/skills-demo.db --mode=fts --split=eval --limit=10

# Recompute SQLite interface catalog + bidirectional dependency rollup (optional --db, --config <json|jsonl>, --links-db, --relink-missing, --no-prune, --embed, --force-embed)
npm run sync-interfaces -- --db=data/corpus/skills-v3.db

# Atomically export a metadata-only public snapshot (--src, --no-gzip, --skip-audit; strips raw SKILL.md, zip_key, internal pipeline_meta fields [preserving only non-sensitive packMode/omittedDocsCount], and excluded_fingerprints; writes .db.gz by default)
npm run export-public-db -- --out data/corpus/skills-public-index.db

# Layer 1: Full-corpus SQLite invariant gate (zero API keys; supports --json, --strict)
npm run audit-db -- --db=data/corpus/skills-v3.db

# Layer 2: Live upstream reachability & soft-404 canary (--top, --per-platform, --min-pass-rate, --json)
npm run canary-links -- --db=data/corpus/skills-v3.db

# Layer 3: Real-corpus REST + MCP + CLI matrix verification (zero API keys; supports --json)
npm run test:corpus -- --db=data/corpus/skills-v3.db

# Layer 4: Real headless Chrome browser E2E (--max-details, --per-platform, --per-lang, --seed, --json; CHROME_NO_SANDBOX=1)
npm run test:e2e -- --db=data/corpus/skills-v3.db --per-platform=2 --per-lang=2
npm run test:e2e -- --url=http://localhost:3000 --per-lang=2 --seed=42
```

> Key pipeline environment variables: `CRAWL_STAGING_DB_PATH`, `SKILL_PACKAGES_DIR`, `SKILLPLEXITY_ENV_FILE`, `SKILLPLEXITY_CURATION_DIR`, `SKILLPLEXITY_RUNTIME_DIR`, `OFFLINE_LLM_PROVIDER` / `OFFLINE_LLM_API_KEY` / `OFFLINE_LLM_BASE_URL` / `OFFLINE_LLM_MODEL`, and crawler tuning knobs (`CLAWHUB_MAX_CURSOR_PAGES`, `MAX_PAGES`, `SKILLHUB_SECONDARY_PAGES`, `SKILLHUB_KEYWORD_PAGES`, `SKILLHUB_CATEGORIES`, `MODELSCOPE_MAX_PAGES`, `SKILLSSH_MAX_CANDIDATES`, `GITHUB_TOPIC_REPOS`, `GITHUB_CODE_DELAY_MS`, `AGENTSKILL_CATEGORY_PAGES`, `AGENTSKILL_QUERY_PAGES`). See [`deployment.md`](./deployment.md) for the server environment table.

---

## 3. Data Integrity & Verification Gates

`daily-refresh.ts` automatically runs local integrity repair (`repairV3Sources`), zero-LLM versioned static fact reconciliation (`reconcileV4StaticFacts`, backfilling stale `pipeline_meta.scannerVersion !== SKILL_CARD_SCANNER_VERSION` primary versions for `data_providers`, `outbound_hosts`, `execution_mode`, `analysis_scope`, `scripts_count`, `script_runtimes`, `no_code -> uninspected` script discovery with `mutation_scope`/`live_trading` reconciliation, fail-closed `clean -> uninspected` and monotonic hard-static `suspicious` escalation, repaired names, and `objects_fts`, followed by `ANALYZE` whenever rows update), and invariant auditing (`auditV3Db`) at the end of every refresh, and `export-public-db.ts` blocks snapshot export if any hard invariant fails (`daily-refresh.ts` also optimizes `objects_fts` into a single compact segment via `optimize` and refreshes `<dbPath>.warmup.bin` and `meta.search_warmup_stamp` for fast sequential cold-start search warmup; `takedown.ts` and standalone `repair-sources.ts` invalidate the sidecar so stale snapshots are never served):

1. **Full-Corpus Invariant Gate (`src/pipeline/audit-db.ts`, `npm run audit-db`)**: verifies zero orphan primary versions, zero zero-source objects, zero `is_primary` mismatches, zero multiple primary versions, zero duplicate exact or same-repo GitHub rows per version, zero `source_count`/`version_count` drift, zero malformed/unencoded URLs, zero residual 2-segment SkillHub URLs, zero missing object embeddings, zero orphan `skill_aliases`, zero missing object names or primary `SKILL.md`, zero duplicate install tab labels, and valid v4 taxonomy enums (plus warnings for `empty_summary`, `placeholder_object_name`, `duplicate_exact_package_entry` [non-public full-content DBs only; emits digests/IDs/lengths without raw Markdown excerpts], `invalid_frontmatter_yaml` [non-public full-content DBs only; emits object/version IDs without raw Markdown excerpts], `stale_static_scanner_version` [non-public, non-synthetic-demo DBs only when `pipeline_meta.scannerVersion !== SKILL_CARD_SCANNER_VERSION`], `legacy_clawhub_slug_urls`, `primary_zero_install_commands`, `cjk_name_tagged_en`, and `untrusted_version_published_at` when any `object_versions.published_at` matches a crawl timestamp or belongs solely to untrusted monorepo/mirror sources via `resolveTrustedVersionPublishedAt`, which `repairV3Sources` clears and syncs to `objects.last_updated`). Title extraction and repair (`extractCleanSkillTitle` / `repairCorruptedSkillName`) stop at a placeholder first H1 and fall back through YAML frontmatter (`title`, `name`, `display_name`, `id`), meaningful non-generic Markdown basenames, parent directory slugs, and upstream `sourceUrl` paths.
2. **Live Upstream Link Canary (`src/pipeline/canary-links.ts`, `npm run canary-links`)**: probes Top-N downloaded skills plus a deterministic stratified sample across all upstream platforms, enforcing a Top-10 zero-failure gate and detecting platform-specific soft-404s (such as SkillHub `<15 KB` empty HTML shells, ModelScope `<5 KB` shells, and ClawHub `409` / `404` API responses).
3. **Real-Corpus API & CLI Matrix (`src/pipeline/verify-corpus.ts`, `npm run test:corpus`)**: boots the real in-process Hono server against the target database and verifies `GET /objects/:id`, `/wiki`, `/skills/:id`, `/file`, `/access`, `POST /mcp`, and `packages/cli` (`info` + explicit `--version`) across top, multi-source, multi-version, and all-platform samples.
4. **Headless Browser E2E Audit (`src/pipeline/e2e-browser.ts`, `npm run test:e2e`)**: drives real headless Chrome/Chromium over native CDP (zero extra npm dependencies; requires local Chrome/Chromium or `CHROME_PATH`) across desktop (`1280×900`) and mobile (`390×844`) viewports in EN and ZH locales. Samples detail pages with a reproducible random seed (`--seed`) from per-platform Top-20 and per-language Top-20 pools (plus multi-source and multi-version objects), verifies real same-origin API requests for filters, `Try:` sample queries, version switching, and update reports, exercises all 5 Connect MCP tabs, and asserts zero uncaught JS exceptions, zero console errors, zero same-origin HTTP `>= 400` / network load failures, zero duplicate install tabs, and zero horizontal overflow.
