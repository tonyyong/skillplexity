# Daily Ingestion & Incremental Refresh Pipeline

Skillplexity maintains corpus freshness via an idempotent 5-step pipeline orchestrated by `src/pipeline/daily-refresh.ts` (`npm run refresh`).

---

## 1. End-to-End Stage Flow

```mermaid
flowchart LR
  S1["1. Incremental Crawl (9 active stages -> crawl-staging.db)"]
  S2["2. Package Extraction & Missing-File Audit"]
  S3["3. 2-Step Identity & Version Resolution"]
  S4["4. Gemini v3.5 Classification, 768d Embedding & Summary"]
  S5["5. Atomic SQLite UPSERT -> Structured Report"]

  S1 --> S2 --> S3 --> S4 --> S5
```

### Step 1 — Parallel Discovery & Enrichment Crawl (`src/pipeline/daily-crawl.ts`)

Runs the nine active crawler and enrichment stages against the local staging database (`data/corpus/crawl-staging.db`, keeping production `skills-v3.db` completely isolated until admission), driven by the multilingual corpus- and ontology-mined query catalog (`data/curation/discovery-queries.json`) and relevance filter (`data/curation/relevance-seeds.json`, covering EN, ZH, JA, KO, ES, and FR). All six `crawl-*` discovery stages run **in parallel** using incremental SQLite `BEGIN IMMEDIATE` merge-upserts (`mergeUpsertSkills` with `busy_timeout = 15000`, preserving existing package metadata and merging cross-platform provenance), followed by concurrent `refresh-metadata` (`REFRESH_CONCURRENCY=6` with per-run GitHub repo caching), `backfill-packages` (`BACKFILL_CONCURRENCY=4`), and `scan-access` (pass `--serial` to `daily-crawl.ts` to force sequential execution):

1. `crawl-skillhub` — Multi-category SkillHub sweep (`pageSize=100` across `professional`, `data-analysis`, `pay-skill`, `business-ops`, `life-service`, `education`, `ai-agent`, `knowledge-management`) plus full-site server-side `?keyword=` search; uses `latestVersion.createdAt` so download counter ticks do not pollute `last_updated`
2. `crawl-clawhub` — Cursor-paginated `/api/v1/skills?category=finance&sort=downloads` walk plus expanded bilingual `/api/v1/search` queries (`nonSuspiciousOnly=true`); deduplicates by `(ownerHandle, slug)` and passes `ownerHandle` across discovery, metadata refresh, and package backfill so multi-publisher slugs resolve cleanly without `409` collisions
3. `crawl-investment` — Multi-page 6-language GitHub Code Search (`per_page=100`, configurable via `GITHUB_MAX_PAGES`) plus GitHub topic repository discovery (`topic:agent-skills`, `topic:claude-skills`) with recursive Git Tree `SKILL.md` resolution
4. `crawl-modelscope` — ModelScope Skills Center (`PUT /api/v1/dolphin/skills`) bilingual keyword search with configurable per-author cap (`MODELSCOPE_MAX_PER_AUTHOR`), recursive file tree inspection, and local package zip assembly
5. `crawl-skillssh` — `robots.txt`-compliant `skills.sh` sitemap enumeration (`sitemap-skills-*.xml`), slug filtering, and direct GitHub `SKILL.md` resolution (attributed to `skillssh`)
6. `crawl-agentskill` — `agentskill.sh` (`category=finance-accounting` + keyword search) with direct GitHub `SKILL.md` resolution (attributed to `agentskill`)
7. `refresh-metadata` — Refreshes stars, forks, downloads, and upstream timestamps while opening `skills-v3.db` read-only (`SKILLS_DB_PATH` / `SKILLS_V3_DB_PATH`) to skip previously excluded records from `excluded_fingerprints` and `data/opt-out-sources.json` (bypassed with `--force`)
8. `backfill-packages` — Fetches upstream package metadata and file manifests concurrently (`BACKFILL_CONCURRENCY=4`), opening `skills-v3.db` read-only to skip already-excluded records (`excluded_fingerprints` and `data/opt-out-sources.json`, bypassed with `--force`), with streaming 20 MB early-abort (no 45s waits on chunked oversized repos), a per-run LRU archive cache deduplicating shared GitHub monorepo ZIP downloads, SHA-aware staleness checks (skipping unchanged 40-char GitHub `blob`/`tree` commit SHAs and ignoring GitHub star/fork `updated_at` bumps while preserving `pushed_at`/release and non-GitHub freshness updates), and a GitHub single-directory Contents API fallback (`fetchMethod: "github-subdir"`) when a monorepo ZIP exceeds 20 MB compressed, 5,000 entries, or 100 MB decompressed; records explicit `completeness` (`complete` / `partial` / `content-only`), `incompleteReason`, and `omittedFileCount` in staging metadata, `object_versions.fingerprint_json`, `objects.verification_level` (`code-inspected` / `partial-package` / `doc-claimed`), and the Gemini v3.5 prompt so incomplete listings are never misjudged as missing files
9. `scan-access` — Static dependency & external-domain scanner (`pip`, `npm`, `domains`, `data_sources`) producing `skill-access@1` profiles (reads `skills-v3.db` read-only to skip already-excluded records unless `--force` is passed)

> Note: `crawl-skillsmp` is retired from the default DAG because the upstream `/api/skills` listing endpoint returns `403`. Historical SkillsMP records remain supported in the schema and backfill adapter.

### Step 2 — Filtering Opt-Outs & Synthesizing New Candidates

* Any candidate whose `cleanPackageSha256`, `skillMdSha256`, `objectId`, or canonical `sourceUrl` matches `excluded_fingerprints` or `data/opt-out-sources.json` is skipped immediately.
* Newly crawled staging records are wrapped cleanly via `synthesizeSkillObject()` so zero newly discovered skills are dropped between staging and production.

### Step 3 — 2-Step Identity & Version Resolution (`src/core/version-resolver.ts`)

* **Deterministic Pass (0 API calls)**: Matches against existing `skills-v3.db` objects by `sourceKey`, `cleanPackageSha256`, `skillMdSha256`, or normalized `upstreamUrl`.
* **Cross-Platform Lineage Pass**: Recalls candidate siblings via shared non-boilerplate file SHA-256, non-generic `frontmatter.name`, or embedding cosine `>= 0.92` with file-tree overlap, then calls `gemini-decision-2` (`same_skill_lineage >= 0.92`).
* When a new version attaches to an existing object, `comparePrimaryVersion()` re-elects the primary version (`semver > lineage hint > author file count > weighted popularity (clean-source stars * 5 + downloads) > published_at`) and keeps all historical versions' `skill_md` intact. Low-trust benchmark/aggregator mirror URLs contribute `0` stars so mega-aggregator repos cannot hijack `primary_version_id`.

### Step 4 — Classification, IO Extraction & Embedding (`daily-refresh.ts` v3 vs. `process-v4.ts` Clean-Slate v4)

> **v3 vs. Clean-Slate v4 scope**: `daily-refresh.ts` (`npm run refresh`), `export-public-db.ts`, `audit-db.ts`, `takedown.ts`, and `backfill-cards.ts` currently operate on the legacy v3 SQLite schema (`skills-v3.db` with `object_facets` and `skill_card_json`). `src/pipeline/process-v4.ts` is the Clean-Slate v4 3-engine processor that builds `v4-clean` SQLite databases (auto-detected at read time by the Hono REST/MCP server and `verify-corpus.ts`). For the exact input/output contracts of the static scanner and every offline/online model call, see [`ai-pipeline-and-models.md`](./ai-pipeline-and-models.md).

For every new or modified skill version processed by the Clean-Slate v4 3-engine pipeline (`src/pipeline/process-v4.ts`):

1. **Static Scanner (0 API calls, `extractStaticFacts()`)**: Inspects full bundled scripts and `SKILL.md` for `scripts_count` (excluding non-logic boilerplate `handler.py`/`install.sh` while retaining dependency extraction), manifests, `pip`/`npm`/OS requirements, `outbound_hosts`, `data_providers`, secret vs. `config_env_vars`, `external_dependencies`, paywall gates, high-signal static security signals (`detectStaticSecuritySignals()`), and deterministic CLI/IO clues (`extractStaticIoClues()` over `argparse`, `click`, `sys.argv`, `to_csv`, `savefig`, `json.dumps`, and `SKILL.md` usage blocks).
2. **Classification & Security Gate (`gemini-decision-2`, 1 prefill call, 0 output tokens)**: Scores admission (`is_investment >= 0.50`, `is_substantive >= 0.40`), `execution_mode`, `data_input`, `access_tier`, `mutation_scope`, `live_trading`, `has_security_risk` (`>= 0.75` or `remote_self_update_overwrite` → `security_status = 'suspicious'`), `implementation_quality`, `language`, 8 `markets`, 10 `asset_classes`, and extensible `INVESTMENT_PHILOSOPHY_TAXONOMY` (including `quantitative`). Skills failing admission or matching 0-script pure MCP-server wrappers (`isPureMcpServerWrapper()`) are hard-purged into `excluded_fingerprints`.
3. **Prose & Startup IO Extraction (`gemini-3.5-flash-lite`, 1 lightweight call, `store: false`)**: Receives `SKILL.md` (up to `5,000` chars), `primaryScript` (up to `4,000` chars), and static CLI/output clues to emit canonical English `summary` (`<= 260`), `expected_input` (`<= 200`), `sample_input` (`<= 260`), optional `expected_output` (`<= 200`, empty if unspecified), `capabilities` (`<= 5 × 200`), `limitations` (`<= 3 × 200`), `doc_code_drift_note` (`<= 260`), `security_note` (`<= 260`), credential rationales, and `quick_start_hints` (`<= 2 × 240`), all truncated strictly at word boundaries (`truncateAtWordBoundary`).
4. **Embedding & Popularity Aggregation (`gemini-embedding-2` + `computeObjectStars()`)**: Generates an L2-normalized 768-dim Int8 vector (`772` bytes: 4-byte Float32 scale + 768 Int8 dims) over the deduplicated structured header + structure-preserving `distillSkillMd(skill_md, 5000)`, and computes non-double-counted `objects.stars` (GitHub-hosted `MAX(stars)` first, platform-native fallback). `skill-card@1` JSON and single-channel Mini Skill Card Markdown are projected dynamically at read time from canonical columns rather than cached as duplicate DB blobs.

### Step 5 — Safe Storage Commit & Structured Reporting

1. **Optional Self-Hosted Object Storage Sync**: If a self-hosting operator explicitly sets `SKILL_PACKAGES_BUCKET` with valid GCS credentials, staging artifacts are batch-uploaded per checkpoint chunk (up to 100 files and bounded by command-line length per `gcloud storage cp` invocation) before committing SQLite rows. If a chunk upload fails, the SQLite batch transaction is not committed so the next run cleanly retries; any earlier uploaded chunks remain idempotently overwritten on retry. By default (`SKILL_PACKAGES_BUCKET` unset), the pipeline operates purely against local SQLite.
2. **True SQLite UPSERT (Incremental Batched Checkpoints)**: Processes candidates in incremental batches (`REFRESH_BATCH_SIZE=150`, `REFRESH_DECIDE_CONCURRENCY=8`), isolating individual Gemini `prohibited_content` safety blocks into `excluded_fingerprints` without aborting the run and committing `objects`, `object_versions`, `object_facets`, `object_sources`, `legacy_id_map`, `objects_fts`, and `excluded_fingerprints` per batch via `BEGIN IMMEDIATE` + `ON CONFLICT DO UPDATE` so interrupted runs resume cleanly with zero wasted Gemini calls.
3. **Structured Update Report**: Writes a timestamped JSON report (`YYYY-MM-DDTHH-mm-ss-SSSZ`) to `update_reports` (surfaced at `#/updates` and `GET /update-reports`), reporting `newCount`, `updatedCount`, `netDelta`, and `summary.purged` for gate-rejected candidates while keeping `deleted` / `deletedCount` at `0` unless existing catalog objects are explicitly removed.

> Deployment to production hosting (such as Cloud Run) is intentionally decoupled from `daily-refresh.ts` so the open-source pipeline contains zero hardcoded cloud project IDs or deployment targets. See [`deployment.md`](./deployment.md) for deployment commands.

---

## 2. CLI Usage

```bash
# Full incremental refresh (crawl -> resolve -> classify -> index -> report)
npm run refresh

# Re-process local staging DB without hitting upstream crawl APIs
npm run refresh -- --skip-crawl

# Run a single crawler stage subset
npx tsx src/pipeline/daily-crawl.ts --only=crawl-skillhub,refresh-metadata

# Permanently remove a skill (author takedown / opt-out) and block re-ingestion
npm run takedown -- --id obj:0123456789abcdef --reason "author-opt-out"

# Repair legacy upstream URLs, cross-platform author attribution, and verify GitHub commit pins
npx tsx src/pipeline/repair-sources.ts --dry-run
npx tsx src/pipeline/repair-sources.ts --resolve-skillhub --resolve-clawhub --pin-github

# Atomically export a metadata-only public snapshot (strips raw SKILL.md/static_facts/llm_semantics, preserves skill_card_json; runs pre-export DB audit by default)
npm run export-public-db -- --out data/corpus/skills-public-index.db

# Backfill or deterministically recompile pre-install skill-card@1 cards (resumable, runnable-first default)
npm run backfill-cards -- --tier=runnable-first --concurrency=12
npm run backfill-cards -- --provider=anthropic-compat --model=<model-id> --tier=runnable-first --concurrency=4
npm run backfill-cards -- --reconcile-only
npm run backfill-cards -- --reconcile-only --tier=all --object-ids-file=/path/to/object-ids.txt

# Layer 1: Full-corpus SQLite invariant gate (zero API keys, ~1s on 9,300+ objects)
npm run audit-db -- --db=data/corpus/skills-v3.db

# Layer 2: Live upstream reachability & soft-404 canary (Top 25 + stratified 6-platform sample)
npm run canary-links -- --db=data/corpus/skills-v3.db

# Layer 3: Real-corpus REST + MCP + CLI matrix verification (zero API keys)
npm run test:corpus -- --db=data/corpus/skills-v3.db

# Layer 4: Real headless Chrome browser E2E (requires Chrome/Chromium or CHROME_PATH; per-platform & per-language Top-20 seeded random sampling)
npm run test:e2e -- --db=data/corpus/skills-v3.db --per-platform=2 --per-lang=2
npm run test:e2e -- --url=https://skillplexity.com --per-lang=2 --seed=42
```

---

## 3. Data Integrity & Verification Gates

`daily-refresh.ts` automatically runs local integrity repair (`repairV3Sources`) and invariant auditing (`auditV3Db`) at the end of every refresh, and `export-public-db.ts` blocks snapshot export if any hard invariant fails:

1. **Full-Corpus Invariant Gate (`src/pipeline/audit-db.ts`, `npm run audit-db`)**: verifies zero orphan primary versions, zero `is_primary` mismatches, zero duplicate same-repo GitHub rows per version, zero `source_count`/`version_count` drift, zero malformed/unencoded URLs, zero residual 2-segment SkillHub URLs, zero duplicate install tab labels, and valid taxonomy enums across every object in the database.
2. **Live Upstream Link Canary (`src/pipeline/canary-links.ts`, `npm run canary-links`)**: probes Top-N downloaded skills plus a deterministic stratified sample across all upstream platforms, detecting platform-specific soft-404s (such as SkillHub `<15 KB` empty HTML shells and ClawHub `409` / `404` API responses).
3. **Real-Corpus API & CLI Matrix (`src/pipeline/verify-corpus.ts`, `npm run test:corpus`)**: boots the real in-process Hono server against the target database and verifies `GET /objects/:id`, `/wiki`, `/skills/:id`, `/file`, `/access`, `POST /mcp`, and `packages/cli` (`info` + explicit `--version`) across top, multi-source, multi-version, and all-platform samples.
4. **Headless Browser E2E Audit (`src/pipeline/e2e-browser.ts`, `npm run test:e2e`)**: drives real headless Chrome/Chromium over native CDP (zero extra npm dependencies; requires local Chrome/Chromium or `CHROME_PATH`) across desktop (`1280×900`) and mobile (`390×844`) viewports in EN and ZH locales. Samples detail pages with a reproducible random seed (`--seed`) from per-platform Top-20 and per-language Top-20 pools (plus multi-source and multi-version objects), verifies real same-origin API requests for filters, `Try:` sample queries, version switching, and update reports, exercises all 4 Connect MCP tabs, and asserts zero uncaught JS exceptions, zero console errors, zero same-origin HTTP `>= 400` / network load failures, zero duplicate install tabs, and zero horizontal overflow.
