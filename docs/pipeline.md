# Daily Ingestion & Incremental Refresh Pipeline

Skillplexity maintains corpus freshness via an idempotent 5-step pipeline orchestrated by `src/pipeline/daily-refresh.ts` (`npm run refresh`).

---

## 1. End-to-End Stage Flow

```mermaid
flowchart LR
  S1["1. Incremental Crawl (7 active stages -> crawl-staging.db)"]
  S2["2. Package Extraction & Missing-File Audit"]
  S3["3. 2-Step Identity & Version Resolution"]
  S4["4. Gemini v3.5 Classification, 768d Embedding & Summary"]
  S5["5. Atomic SQLite UPSERT -> Structured Report"]

  S1 --> S2 --> S3 --> S4 --> S5
```

### Step 1 — Incremental Staging Crawl (`src/pipeline/daily-crawl.ts`)

Runs the seven proven crawler and enrichment stages against the local staging database (`data/corpus/crawl-staging.db`, keeping production `skills-v3.db` completely isolated until admission):

1. `crawl-skillhub` — SkillHub listings (uses `latestVersion.createdAt` so download counter ticks do not pollute `last_updated`)
2. `crawl-clawhub` — ClawHub listings
3. `crawl-skillsmp` — SkillsMP listings
4. `crawl-investment` — Curated GitHub investment skill discovery
5. `refresh-metadata` — Refreshes stars, forks, downloads, and upstream timestamps
6. `backfill-packages` — Fetches upstream package metadata and file manifests for local static inspection
7. `scan-access` — Static dependency & external-domain scanner (`pip`, `npm`, `domains`, `data_sources`) producing `skill-access@1` profiles

### Step 2 — Filtering Opt-Outs & Synthesizing New Candidates

* Any candidate whose `cleanPackageSha256`, `skillMdSha256`, `objectId`, or canonical `sourceUrl` matches `excluded_fingerprints` or `data/opt-out-sources.json` is skipped immediately.
* Newly crawled staging records are wrapped cleanly via `synthesizeSkillObject()` so zero newly discovered skills are dropped between staging and production.

### Step 3 — 2-Step Identity & Version Resolution (`src/core/version-resolver.ts`)

* **Deterministic Pass (0 API calls)**: Matches against existing `skills-v3.db` objects by `sourceKey`, `cleanPackageSha256`, `skillMdSha256`, or normalized `upstreamUrl`.
* **Cross-Platform Lineage Pass**: Recalls candidate siblings via shared non-boilerplate file SHA-256, non-generic `frontmatter.name`, or embedding cosine `>= 0.92` with file-tree overlap, then calls `gemini-decision-1` (`same_skill_lineage >= 0.92`).
* When a new version attaches to an existing object, `comparePrimaryVersion()` re-elects the primary version (`semver > lineage hint > author file count > downloads > published_at`) and keeps all historical versions' `skill_md` intact.

### Step 4 — Classification, Embedding & Summary Generation

For every new or modified skill version:

1. **Classification (`gemini-decision-1`, prompt `v3.5`)**: Single prefill call scoring admission (`is_investment >= 0.50`, `is_substantive >= 0.45`), `quality_score`, `content_type`, `requires_credentials`, `pricing_model`, `primary_language`, 5 geographic markets, 8 asset classes, and 8 investment philosophies.
2. **Hard Purge of Rejected Candidates**: Skills failing admission (non-investment, empty husks missing referenced scripts/CSVs, hardcoded local Windows paths, or paywall-only shells) are never admitted to `objects`; their fingerprints are logged in `excluded_fingerprints` and temporary staging artifacts are deleted.
3. **Summary & Tags (`gemini-3.5-flash-lite`)**: Called via the Gemini Interactions API (`POST /v1/interactions`, `store: false`, JSON schema output) **only** for newly admitted skills that lack a concise summary.
4. **Embedding (`gemini-embedding-2`)**: Generates an L2-normalized 768-dimensional vector over structured metadata + `SKILL.md` head and quantizes it to a 768-byte `Int8` blob.

### Step 5 — Safe Storage Commit & Structured Reporting

1. **Optional Self-Hosted Object Storage Sync**: If a self-hosting operator explicitly sets `SKILL_PACKAGES_BUCKET` with valid GCS credentials, staging artifacts are synced before committing SQLite rows. By default (`SKILL_PACKAGES_BUCKET` unset), the pipeline operates purely against local SQLite.
2. **True SQLite UPSERT**: Updates `objects`, `object_versions`, `object_facets`, `object_sources`, `legacy_id_map`, and `objects_fts` inside a single transaction using `ON CONFLICT DO UPDATE` (never `INSERT OR REPLACE`, which would cascade-delete child versions).
3. **Structured Update Report**: Writes a timestamped JSON report (`YYYY-MM-DDTHH-mm-ss-SSSZ`) to `update_reports` (surfaced at `#/updates` and `GET /update-reports`).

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

# Export a metadata-only public snapshot (strips raw third-party SKILL.md bodies for GitHub Releases)
npm run export-public-db -- --out data/corpus/skills-public-index.db
```
