# Skillplexity Data Schema (Clean-Slate v4)

Single source of truth for the Skillplexity SQLite catalog schema, column length/truncation contracts, upstream popularity metric rules, MECE classification taxonomy, structure-preserving `SKILL.md` distillation (`distillSkillMd`), Stage 1/Stage 2 search inputs, and real-time `skill-card@1` projection. For the complete input/output specification of the full-ZIP static scanner and all offline/online AI call sites, see [`ai-pipeline-and-models.md`](./ai-pipeline-and-models.md).

---

## 1. Design Principles

1. **Single Source of Truth (3 Core Tables)**: All skill identity, version facts, MECE classifications, dependencies, safety signals, and upstream listings live in `objects`, `object_versions`, and `object_sources`. There is no separate `object_facets` table and no overlapping cached JSON blobs (`access_profile_json`, `static_facts_json`, `llm_semantics_json`, `skill_card_json`).
2. **Real-Time Projection (No Stored Rendered Markdown)**: `skill-card@1` JSON (for REST/Web UI), single-channel Mini Skill Card Markdown (for MCP `inspect_skills`), compact MCP `search_skills` triage cards, and Stage 2 reranking lines are projected dynamically in memory (< 0.1 ms/card) from canonical SQLite columns. Updating card wording, agent-tailored install directories, or UI layouts takes effect across the entire catalog immediately with zero DB backfills.
3. **Clean Column Names**: Array and structured-object columns store UTF-8 JSON inside SQLite `TEXT` columns using plain domain names (no `_json` suffixes); `src/core/schema-v4.ts` owns all serialization and parsing.
4. **Canonical English Metadata & One Summary**: `objects.summary` is the single canonical summary across Web UI, REST, MCP, and search. All LLM-generated metadata fields (`summary`, `expected_input`, `expected_output`, `capabilities`, `limitations`, `doc_code_drift_note`, `security_note`, credential `rationale`) are written in concise English regardless of the skill's source language (`objects.language` preserves the original `SKILL.md` language for internal/Web filtering only and is never exposed in MCP).
5. **Locked Access Tier**: `object_versions.access_tier` strictly preserves the 4-tier third-party API/credential model (`free`, `free_with_key`, `freemium`, `paid`). Skillplexity itself is free.
6. **Offline Single-Pass Division of Labor (Zero Offline Decision API Calls)**:
   - **Stage 0 — Static Scanner + Deterministic Language + 1 MB Packer (local, 0 API calls)**: deterministic full-ZIP code/manifest/domain/env/package/CLI-arg/output-clue/security-signal inspection, deterministic `detectSkillLanguage()`, and full verbatim (`<= 1 MB`) or 5-tier output-relevance packaging (`> 1 MB`).
   - **Stage 1 — Single-Pass Full-Package LLM (`glm-5.3-flash` Low default, `thinking: disabled`, `temperature: 0`, 1M window; or `--provider gemini` fallback, `v4-singlepass@2.7`)**: emits all admission, MECE classifications, multi-label domain axes (`markets`, `asset_classes`, `investment_philosophy`), security/code audit notes, canonical English prose, startup IO (`expected_input`, `expected_output`), credentials, `quick_start_hints`, `linkedInterfaces` (grounded against deterministic candidate recall from `interfaces`), and `unmatchedInterfaces` discovery clues in 1 call (24 JSON keys), followed by deterministic post-guardrails and bidirectional interface dependency rollup (`applyInterfaceDependencyRollup`).
   - **Stage 2 — Dense Embedding (`gemini-embedding-2`, 768d -> 772-byte Int8 BLOB)**: embeds deduplicated structured header + `distillSkillMd(skill_md, 5000)`. Online Stage 2 search reranking continues to use `gemini-decision-2` (`v1beta/decisions`, 0 output tokens).

---

## 2. Core Tables

### 2.1 `objects` (Canonical Logical Skill Identity — 14 Columns)

| Column | SQLite Type | Length / Cap (Enforced) | Producer / Source | Calculation & Rules | Concrete Sample |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `object_id` | `TEXT PRIMARY KEY` | Fixed 20 chars (`obj:` + 16 hex) | Version resolver | Deterministic canonical hash ID. | `"obj:2e2cb75f0293d076"` |
| `name` | `TEXT NOT NULL` | `<= 200` chars *(DB `CHECK`)* | Crawler + title cleaner | Cleaned display name (`repairCorruptedSkillName` strips YAML fences, coding headers, decorative banner wrappers such as `=== ... ===`, and escaped Unicode). | `"Yahoo Finance CLI"` |
| `author` | `TEXT NOT NULL` | `<= 120` chars *(DB `CHECK`)* | Crawler aggregation | Primary author/org handle from highest-trust source (`<= 80` chars rendered in Markdown). | `"24mlight"` |
| `summary` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Single-Pass LLM (fallback: crawler) | Single canonical 1-sentence English summary (`MAX_SUMMARY_CHARS`). | `"Fetches stock prices, fundamentals, earnings, options, and historical data from Yahoo Finance using the yfinance library."` |
| `language` | `TEXT NOT NULL` | `<= 16` chars *(DB `CHECK`; enum enforced in app)* | Deterministic (`detectSkillLanguage`) | Primary doc language (`en`, `zh`, `ja`, `ko`, `es`, `fr`, `other`) detected deterministically from skill `name` + stripped `SKILL.md` (Hangul, Kana with Kana/Han ratio guard before Han so Japanese Kanji titles stay `ja` and Chinese docs quoting Kana stay `zh`, Portuguese guard before `es`). Internal/Web UI only; omitted from MCP. | `"en"` |
| `primary_version_id` | `TEXT NOT NULL` | Fixed 20 chars (`ver:` + 16 hex) | Version resolver | Active primary `object_versions.version_id` (`semver > lineage > author files > weighted popularity > published_at`). | `"ver:a1b2c3d4e5f60718"` |
| `downloads` | `INTEGER NOT NULL` | 64-bit int (`>= 0`) | Crawler aggregation | Sum of platform-reported `downloads` (`skillhub`, `clawhub`, `modelscope`). Never summed with `installs`. | `22949` |
| `installs` | `INTEGER NOT NULL` | 64-bit int (`>= 0`) | Crawler aggregation | Sum of platform-reported `installs` (`clawhub`, `skillhub`, `agentskill`). Stored separately; hidden in Skill Card Markdown. | `559` |
| `stars` | `INTEGER NOT NULL` | 64-bit int (`>= 0`) | Deterministic (`computeObjectStars`) | Non-double-counted popularity: `MAX(stars)` across non-low-trust GitHub-hosted sources (`github`, `skillssh`, `agentskill`, `skillsmp`); fallback `MAX(stars)` across platform-native sources only if GitHub stars = `0`. | `104` |
| `source_count` | `INTEGER NOT NULL` | Int (`>= 0`) | Crawler aggregation | Distinct active `(platform, url)` listings in `object_sources`. | `2` |
| `version_count` | `INTEGER NOT NULL` | Int (`>= 1`) | Crawler aggregation | Distinct indexed rows in `object_versions`. | `2` |
| `first_seen` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) | Crawler (`crawledAt`) | First-indexed timestamp (`indexedAt`, validated `>= 2025-01-01`; never upstream repo `createdAt`). | `"2026-01-07T08:12:00.000Z"` |
| `last_updated` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) or `""` | Crawler + version resolver | Primary version's trusted upstream publish timestamp (`""` when unknown; never crawl time or monorepo/mirror repo-level `pushedAt`). | `"2026-06-15T10:00:00.000Z"` |
| `embedding` | `BLOB NOT NULL` | Fixed 772 bytes *(4-byte Float32 scale + 768 Int8 dims; DB `CHECK`)* | `gemini-embedding-2` | Int8-quantized 768-dim vector over deduplicated structured header + `distillSkillMd(skill_md, 5000)`. | `<Buffer 772 bytes>` |

#### Upstream Popularity Metric Mapping (`downloads` vs. `installs` vs. `stars`)

Each upstream platform exposes a different subset of metrics. Skillplexity stores raw platform metrics cleanly into their respective columns without conflating or double-counting them:

| Platform | Raw `downloads` | Raw `installs` | Raw `stars` | Contributes to `objects.stars` |
| :--- | :--- | :--- | :--- | :--- |
| `github` | — | — | `stargazers_count` | Tier 1 (`MAX`) |
| `skillssh` | — | — | GitHub `stargazers_count` | Tier 1 (`MAX`) |
| `agentskill` | — | `installCount` | `githubStars` | Tier 1 (`MAX`) |
| `skillsmp` | — | — | GitHub `stars` | Tier 1 (`MAX`) |
| `clawhub` | `stats.downloads` | `stats.installsAllTime` / `installsCurrent` | `stats.stars` (site stars) | Tier 2 fallback (`MAX`) |
| `skillhub` | `downloads` | `installs` | `stars` (site stars) | Tier 2 fallback (`MAX`) |
| `modelscope` | `DownloadCount` | — | `Likes` | Tier 2 fallback (`MAX`) |

> On platforms that report both `downloads` and `installs` (`clawhub`, `skillhub`), `installs` is empirically a strict subset of `downloads` (`~3.4%` average ratio across sampled production records, `0%` cases where `installs > downloads`). Therefore `downloads` and `installs` are **never summed**; Skill Card Markdown displays `downloads` and `stars` only.

---

### 2.2 `object_versions` (Canonical Version Facts & Classifications — 44 Columns)

| Group | Column | SQLite Type | Length / Cap (Enforced) | Producer / Source | Calculation & Rules | Concrete Sample |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Identity & Archive** | `version_id` | `TEXT PRIMARY KEY` | Fixed 20 chars (`ver:` + 16 hex) | Version resolver | Canonical version ID. | `"ver:a1b2c3d4e5f60718"` |
| | `object_id` | `TEXT NOT NULL FK` | Fixed 20 chars | Version resolver | Parent `objects.object_id` (`ON DELETE CASCADE`). | `"obj:2e2cb75f0293d076"` |
| | `skill_id` | `TEXT NOT NULL` | `<= 128` chars | Crawler | Legacy/single-source skill identifier. | `"skill:24mlight-yahoo-finance"` |
| | `version_label` | `TEXT NOT NULL` | `<= 64` chars *(DB `CHECK`)* | Crawler | Semantic version or commit/release tag (`<= 40` chars rendered). | `"v1.0.0"` |
| | `published_at` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) or `""` | Crawler | Trusted upstream release timestamp (registry release date or dedicated single-skill GitHub `latestReleaseAt`/`pushedAt`, validated via `resolveTrustedVersionPublishedAt` against version sources, `root_dir`, and `object_sources.fetched_at`; `""` when unknown, never `crawledAt` or monorepo/mirror repo `pushedAt`). | `"2026-06-15T10:00:00Z"` |
| | `is_primary` | `INTEGER NOT NULL` | `0` or `1` | Version resolver | `1` for primary version, `0` otherwise. | `1` |
| | `downloads` | `INTEGER NOT NULL` | Int (`>= 0`) | Crawler | Version-level download count. | `22949` |
| | `entry_path` | `TEXT` | Relative path (`<= 256` chars) | Crawler | Entry document path inside package (default `SKILL.md`). | `"SKILL.md"` |
| | `root_dir` | `TEXT NOT NULL` | Relative path (`<= 256` chars) | Crawler | Monorepo subdirectory root (empty for repo root). | `"skills/yahoo-finance"` |
| | `zip_key` | `TEXT` | Storage key (`<= 256` chars) | Crawler | Archive key (nulled in public exports; never exposed via MCP). | `"packages/abc123.zip"` |
| | `package_sha256` | `TEXT` | Fixed 64 hex chars (or `NULL`) | Crawler | SHA-256 of all kept package files. | `"e3b0c442..."` |
| | `clean_package_sha256` | `TEXT` | Fixed 64 hex chars (or `NULL`) | Version resolver | Wrapper-stripped package SHA-256 (excludes platform metadata wrappers such as `_meta.json`/`_skillhub_meta.json`) used for cross-platform dedup and wrapper-invariant local ZIP integrity verification. | `"9f86d081..."` |
| | `skill_md` | `TEXT NOT NULL` | Unbounded raw doc | Crawler | Raw `SKILL.md` text (stripped in public exports; never exposed via MCP). | `"# Yahoo Finance CLI\n..."` |
| | `file_tree` | `TEXT NOT NULL` | Unbounded JSON array | Crawler | JSON array of `{ path, size, sha256 }` (never exposed via MCP). | `[{"path":"scripts/yf.py","size":4820}]` |
| **Purpose & Domain** | `markets` | `TEXT NOT NULL` | 0–3 items (enum array) | Single-Pass LLM + normalizer + interface rollup | JSON array from 9-value `V4_MARKETS` (`CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`, `OTHER`). `OTHER` represents single unlisted domestic markets (India, Korea, Iran, Vietnam, Brazil, etc.); `4+` specific regions or `["GLOBAL"]` normalize to `["GLOBAL"]` without mixing `GLOBAL` and specific regions. | `["US"]` |
| | `asset_classes` | `TEXT NOT NULL` | 0–10 items (enum array) | Single-Pass LLM | JSON array from `V4_ASSET_CLASSES` (`stock`, `fund_etf`, `reit`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`, `macro`). | `["stock", "option"]` |
| | `investment_philosophy` | `TEXT NOT NULL` | 1–9 items (taxonomy array) | Single-Pass LLM | JSON array from extensible `INVESTMENT_PHILOSOPHY_TAXONOMY` (incl. `quantitative`) or `["Neutral"]`. | `["indexing", "value"]` |
| | `expected_input` | `TEXT NOT NULL` | `<= 200` chars *(DB `CHECK`, word-boundary)* | Static CLI clues + Single-Pass LLM | Concise English phrase stating required startup input (`""` if unspecified). | `"US stock/ETF ticker and optional command with flags"` |
| | `expected_output` | `TEXT NOT NULL` | `<= 200` chars *(DB `CHECK`, word-boundary)* | Static output clues + Single-Pass LLM | Optional deliverable description ONLY when evidenced by docs/code (`""` otherwise). | `"JSON history or terminal table"` |
| | `capabilities` | `TEXT NOT NULL` | `0–5` items × `<= 200` chars/item | Single-Pass LLM | JSON array of factual English capability bullets (word-boundary; secondary versions store `[]`). | `["Fetch stock prices, quotes, fundamentals, and earnings data"]` |
| | `limitations` | `TEXT NOT NULL` | `0–3` items × `<= 200` chars/item | Single-Pass LLM | JSON array of concrete caveats/prerequisites (word-boundary). | `["Requires Python 3.11+ and uv package manager"]` |
| | `execution_mode` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Single-Pass LLM + static guard | `runnable_script`, `api_or_cli_guide`, or `methodology_guide`. | `"runnable_script"` |
| | `data_input` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Single-Pass LLM + static guard | `built_in_fetcher`, `requires_user_data`, `hybrid`, or `none`. | `"built_in_fetcher"` |
| **Trust & Safety** | `analysis_scope` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Deterministic | `static_and_ai`, `static_scripts_only`, or `doc_only`. | `"static_and_ai"` |
| | `package_source` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Static scanner | `zip` or `db_metadata_only`. | `"zip"` |
| | `scripts_count` | `INTEGER NOT NULL` | Int (`>= 0`) | Static scanner | Executable business scripts (excludes boilerplate `handler.py`/`install.sh` while retaining dependency extraction). | `1` |
| | `has_manifest` | `INTEGER NOT NULL` | `0` or `1` | Static scanner | `1` if `requirements.txt`/`pyproject.toml`/`package.json`/`Pipfile`/`environment.yml` bundled. | `0` |
| | `security_status` | `TEXT NOT NULL` | Enum (`<= 16` chars) | Static scanner + Single-Pass LLM | `clean`, `suspicious` (**hard-excluded from search**), or `uninspected`. | `"clean"` |
| | `security_note` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Single-Pass LLM / static fallback | Concise explanation when `security_status = 'suspicious'` (`""` otherwise). | `""` |
| | `implementation_quality` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Single-Pass LLM + system guard | `code_implementation`, `doc_code_mismatch` (`-0.10`, including `scripts_count === 0` packages whose `SKILL.md` requires absent local scripts, downgrading `built_in_fetcher` to `none` unless `api_or_cli_guide`), `stub_or_mock` (**hidden**), `no_code`, `uninspected` (`-0.03`). | `"code_implementation"` |
| | `doc_code_drift_note` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Single-Pass LLM | Concrete explanation when `implementation_quality` is `'doc_code_mismatch'` or `'stub_or_mock'` (`""` otherwise). | `""` |
| | `mutation_scope` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Single-Pass LLM + static guard | `read_only`, `local_write`, `external_mutation`, or `unverified` (set ONLY when `scripts_count > 0` without full script inspection, never from doc-keyword regex overrides on `doc_only` / `static_and_ai`). | `"read_only"` |
| | `live_trading` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Single-Pass LLM + static guard | Neutral capability state (`0` penalty): `none`, `paper_or_backtest`, `live_broker_order`, or `unverified` (set ONLY when `scripts_count > 0` without full script inspection). | `"none"` |
| | `warnings` | `TEXT NOT NULL` | `string[]` (10 active v4 enum codes) | Deterministic aggregator | Orthogonal caveat codes (`incomplete_pre_strip_inspection`, `invalid_frontmatter_yaml`, `no_manifest_with_third_party_imports`, `oversized_or_unextracted_scripts`, `oversized_or_unextracted_docs`, `pinned_hash_requirements_risk`, `references_hardcoded_local_path`, `self_installs_packages_at_runtime`, `secondary_version_uninspected`, `vendored_unused_broker_code`). `invalid_frontmatter_yaml` is also evaluated live during `projectSkillCardFromV4()`. Legacy v3 cards may also retain `mirror_missing_scripts`. | `["no_manifest_with_third_party_imports"]` |
| **Runtime & Access** | `access_tier` | `TEXT NOT NULL` | Enum (`<= 16` chars) | Single-Pass LLM + paywall guard | Locked 4-tier external API/key model: `free`, `free_with_key`, `freemium`, `paid`. | `"free"` |
| | `credentials` | `TEXT NOT NULL` | Full in DB; `<= 15` on card (`rationale <= 140`, `envVar <= 64`) | Static evidence + Single-Pass LLM rationale | JSON array of `{ provider, envVar, authMechanism, accessTier, required, rationale, evidenceSource }` (`+ (+N more)` in Markdown); optional/fail-open rationale reconciles `required` to `false` when no static `hardFail` exists. | `[{"provider":"EDINET","envVar":"EDINET_API_KEY","authMechanism":"env_var","accessTier":"free_with_key","required":true,"rationale":"Free FSA EDINET v2 key","evidenceSource":"static_text+llm_verified"}]` |
| | `config_env_vars` | `TEXT NOT NULL` | Full in DB; `<= 20` on card | Static scanner + user-facing filter | Non-secret user-facing runtime/identity env vars (`filterUserFacingConfigEnvVars()` strips generic internal `HOST`/`PORT`/`URL`/`BASE_URL`/`*_DIR`/`*_PATH`/`DEFAULT_*` vars; `+ (+N more)` in Markdown). | `["SEC_USER_AGENT"]` |
| | `script_runtimes` | `TEXT NOT NULL` | `0–8` runtime strings | Static scanner | Script runtime environments (`python`, `node`, `bash`, etc.). | `["python"]` |
| | `package_dependencies` | `TEXT NOT NULL` | Full in DB; `<= 20` pkgs in Markdown | Static scanner | `{ pip: string[], npm: string[], systemRequirements: string[] }` (excludes local `.py` modules/repo roots and test/fixture files; respects Python manifests; `+ (+N more)` in Markdown). | `{"pip":["yfinance"],"npm":[],"systemRequirements":[]}` |
| | `external_dependencies` | `TEXT NOT NULL` | Bounded JSON object | Static scanner | `{ mcps: string[], skills: string[], cliTools: string[] }` (extracts `mcp__<server>__<tool>` server names; excludes package installers such as `clawhub` from runtime `cliTools`). | `{"mcps":[],"skills":[],"cliTools":["uv"]}` |
| | `data_providers` | `TEXT NOT NULL` | Full in DB; `<= 4` on search card | Static scanner | Canonicalized upstream financial data providers (`Yahoo Finance`, `SEC EDGAR`, `AkShare`, `EastMoney`, etc.; split and deduplicated via `normalizeDataProviders`). | `["Yahoo Finance"]` |
| | `outbound_hosts` | `TEXT NOT NULL` | Full in DB; `<= 20` card / `<= 8` MD §1 | Static scanner | Statically detected outbound hostnames excluding test/fixture files, loopback IPs, RFC 2606 TLDs, and placeholder domains; rendered in Markdown §1 only as fallback when `data_providers` is empty (`+ (+N more)`). | `["query1.finance.yahoo.com"]` |
| **Usage & Provenance** | `quick_start_hints` | `TEXT NOT NULL` | `0–2` items × `<= 200` chars/item | Single-Pass LLM + sanitizer | Allowlist-sanitized CLI invocation examples (`MAX_QUICK_START_HINT_CHARS = 200`; forced `[]` when `scripts_count === 0`). | `["uv run yf.py price AAPL --output json"]` |
| | `pipeline_meta` | `TEXT NOT NULL` | Compact JSON object | System | `{ scannerVersion, provider, llmModel, packMode, rawTextBytes, packedBytes, omittedScriptsCount, omittedDocsCount, semanticsVersion, processedAt }` plus optional zero-LLM static reconciliation metadata (`staticReconciledAt`, `staticReconcileIncomplete`, `staticReconcilePartialVersion`, `staticReconcileReason` (`oversized_zip_entries`, `exceeded_total_bytes`, `incomplete_zip`, `missing_local_zip`, `zip_integrity_mismatch`, `archive_unreadable`, `missing_expected_paths`), `malformedPreviousPipelineMeta`); `db_metadata_only` rows opportunistically read valid local ZIPs without requiring them for completion. Public metadata exports strip all internal fields and preserve only non-sensitive `packMode` and `omittedDocsCount` so `companionAnalysisCoverage` stays faithful. | `{"scannerVersion":"access-scanner@5.10","provider":"glm","llmModel":"glm-5.3-flash","packMode":"full_verbatim","rawTextBytes":18420,"packedBytes":18690,"omittedScriptsCount":0,"omittedDocsCount":0,"semanticsVersion":"v4-singlepass@2.6","processedAt":"2026-12-20T12:00:00Z"}` |

### 2.3 `object_sources` (Upstream Platform Listings — 11 Columns)

| Column | SQLite Type | Length / Cap | Definition | Concrete Sample |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `INTEGER PRIMARY KEY` | Auto-increment int | Listing row ID. | `1042` |
| `object_id` | `TEXT NOT NULL FK` | Fixed 20 chars | Parent `objects.object_id`. | `"obj:2e2cb75f0293d076"` |
| `version_id` | `TEXT` | Fixed 20 chars (or `NULL`) | Linked `object_versions.version_id` (version-scoped provenance). | `"ver:a1b2c3d4e5f60718"` |
| `platform` | `TEXT NOT NULL` | Enum (`<= 16` chars) | Source platform (`github`, `clawhub`, `skillhub`, `modelscope`, `skillssh`, `agentskill`, `skillsmp`). | `"github"` |
| `url` | `TEXT NOT NULL` | URL (`<= 512` chars) | Canonical upstream source URL (pinned commit SHA for GitHub when resolved). | `"https://github.com/24mlight/StockClaw/blob/787233.../skills/yahoo-finance/SKILL.md"` |
| `raw_id` | `TEXT NOT NULL` | `<= 200` chars | Platform-native identifier (`owner/repo`, slug, etc.). | `"24mlight/StockClaw"` |
| `author` | `TEXT NOT NULL` | `<= 120` chars | Listing publisher handle. | `"24mlight"` |
| `downloads` | `INTEGER NOT NULL` | Int (`>= 0`) | Platform-reported download count for this listing (`0` when unsupported). | `0` |
| `stars` | `INTEGER` | Int (`>= 0` or `NULL`) | Platform-reported stars/likes for this listing. | `104` |
| `license` | `TEXT` | `<= 40` chars (or `NULL`) | SPDX or declared license identifier when available; placeholder values (`NOASSERTION`, `None`, `Unknown`, `Other`, etc.) are normalized to `NULL` via `normalizeLicense()`. | `"MIT"` |
| `fetched_at` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) | Timestamp when metadata was last fetched. | `"2026-12-18T00:00:00Z"` |

### 2.4 Financial Data Interface Catalog Tables (3 Tables)

- **`interfaces`**: Canonical verified catalog of upstream financial/investment data APIs, SDK wrappers, MCP servers, WebSockets, and portals (`interface_id PRIMARY KEY`, `name`, `provider`, `aliases`, `kind`, `official_status`, `side_effect_class`, `access_tier`, `auth_type`, `purpose`, `datasets_by_tier`, `scope`, `base_hosts`, `env_var_patterns`, `package_names`, `mcp_names`, `api_versions`, `wraps_interface_ids`, `free_tier_limits`, `docs_url`, `discovered_from`, `linked_skill_count`, `verification_status`, `last_verified_at`, `embedding BLOB`, `embedding_hash`). SQLite is the single source of truth (distributed via `skills-public-index.db.gz`, with a lightweight synthetic subset in `data/demo/skills-demo.db`, and optional local JSON/JSONL bulk import via `npm run sync-interfaces -- --config <path> --embed`). `embedding` stores an L2-normalized 768-dim Int8 `gemini-embedding-2` vector (`772` bytes) computed over positive natural-language semantics only (`name`/`provider`, `purpose`, readable `datasets_by_tier`, `scope.markets` excluding `OTHER`, `scope.asset_classes`, readable `kind`/`access_tier` + non-default `side_effect_class`, and deduplicated `aliases`/`packages`/`mcp_names`, strictly excluding `free_tier_limits`, `base_hosts`, `env_var_patterns`, `docs_url`, and operational metadata). Enforces 4 hardcoded invariants in `normalizeInterfaceCatalogEntry` and `auditInterfaceCatalogDb`:
  1. `access_tier = 'free'` strictly requires `auth_type IN ('none', 'user_agent_header')`; non-`free` tiers forbid `none`/`user_agent_header`.
  2. `verification_status = 'l3_live_verified'` is strictly allowed only when `access_tier = 'free'` (monotonically clamped to `l2_endpoint_reachable` on tier upgrades); orthogonal 5-level hierarchy: `l3_live_verified` > `l2_endpoint_reachable` > `l1_docs_reachable` > `l0_unreachable` > `deprecated`.
  3. `datasets_by_tier` strictly aligns with `access_tier` (`paid` forbids `free`/`free_with_key` keys; `free` forbids `paid` key).
  4. Non-empty non-placeholder `docs_url`, pure ASCII core fields, closed 9-value `scope.markets` without `GLOBAL`+specific mixing, clean `mcp_names`, disjoint `base_hosts`, and exact materialized `linked_skill_count` parity.
- **`object_version_interfaces`**: Normalized many-to-many link table (`version_id`, `interface_id`, `requirement` [`required | optional`], `observed_version`, `PRIMARY KEY (version_id, interface_id)`). Drives deterministic bidirectional dependency rollup (`applyInterfaceDependencyRollup`):
  - `access_tier`: 3-step mapping (`interfaceTier` from required max / optional-only fetcher min / pure methodology-guide `free` guard, combined via `max` with uncovered LLM-verified required skill-own paywall credentials).
  - `data_providers`: canonical interface names replace raw strings while retaining non-cataloged long-tail providers.
  - `credentials`: preserves skill `envVar` bindings, aligns matched credential `accessTier` to verified interfaces, and strips `static_only` noise on all-`free` skills.
  - `markets`: backfills empty `[]` from required interfaces and enforces the upper-bound subset clamp (`skill.markets ⊆ ⋃ Interfaces`) on pure `built_in_fetcher` skills without extra unlinked providers.
  - `live_trading`: clamps pure `methodology_guide + none` skills with zero `order_execution`/`account_mutation` interfaces to `none`, while preserving `live_broker_order` on executable skills (safety-first) and logging `liveTradingConflict` diagnostics.
  - `warnings`: appends `deprecated_api_version` and `l0_unreachable` warnings only.
- **`interface_check_logs`**: Operational periodic reachability check history created on demand by `ensureInterfaceCheckLogsTable` / `npm run verify-interfaces` (`id`, `interface_id`, `checked_at`, `probe_url`, `probe_key`, `prev_status`, `http_code`, `latency_ms`, `error_class`, `applied_status`, `note`). Tracks `probe_key`-scoped distinct-day failure and strong-dead streaks for hysteresis upgrades, downgrades, and `deprecated` marking without storing raw query strings or credentials; dropped from public metadata-only snapshots (`skills-public-index.db.gz`).

### 2.5 Auxiliary Tables (5 Tables)

- **`skill_aliases`**: Lightweight historical ID resolution table (`skill_id PRIMARY KEY`, `object_id` FK `ON DELETE CASCADE`, `version_id`) preserving merged legacy `skill_id` aliases so `/skills/:id`, `/skills/:id/access`, `/objects/resolve`, and takedowns keep resolving every historical identifier.
- **`objects_fts`**: SQLite FTS5 virtual table (`object_id UNINDEXED`, `name`, `summary`, `capabilities`, `expected_input`, `env_vars`, `skill_md`, tokenizer `unicode61 tokenchars '_'`, indexing tokenized `env_vars` + `data_providers` in `env_vars` and up to `MAX_V4_FTS_SKILL_MD_CHARS = 24,000` chars of `skill_md` in private full-content DBs while public snapshots strip `skill_md` to `""`) synced programmatically via `upsertV4FtsRow` (no SQLite triggers) and used for offline fallback when `GEMINI_API_KEY` is unavailable.
- **`excluded_fingerprints`**: Permanent opt-outs, takedowns, and rejected/pure-MCP-wrapper exclusions (`fingerprint`, `object_id`, `skill_id`, `name`, `source_url`, `reason`, `is_investment_prob`, `is_substantive_prob`, `excluded_at`).
- **`update_reports`**: Daily incremental refresh JSON reports (`run_date`, `generated_at`, `report_json`).
- **`meta`**: Catalog-level metadata (`schema_version = "v4-clean"`, `distribution_mode`, etc.).

#### Indexes (17 SQLite Indexes)
`idx_v4_objects_dl`, `idx_v4_objects_browse_dl`, `idx_v4_objects_lang`, `idx_v4_objects_updated`, `idx_v4_versions_obj`, `idx_v4_versions_skill`, `idx_v4_versions_exec_mode`, `idx_v4_versions_clean_sha`, `idx_v4_versions_browse_cover`, `idx_v4_versions_search_lean`, `idx_v4_sources_obj`, `idx_v4_excluded_url`, `idx_skill_aliases_object`, `idx_interfaces_tier`, `idx_interfaces_linked_cnt`, `idx_ovi_iface`, `idx_interface_check_logs_iface_time` (on private `interface_check_logs` only). `initV4Schema`, `repairV3Sources`, and `exportPublicIndexDb` also populate `sqlite_stat1` via `ANALYZE` so cold-start browse, visibility counts, and facet aggregation stay index-only (`USING COVERING INDEX idx_v4_versions_browse_cover`) and Stage-1 lean search warmup stays index-only (`USING COVERING INDEX idx_v4_versions_search_lean`) without scanning inline `skill_md` or `file_tree` overflow pages.

### 2.6 Admission & Exclusion Reason Reference (`excluded_fingerprints.reason`)

| Reason Code | Emitted By | Meaning & Criteria | Re-ingestion Behavior |
| :--- | :--- | :--- | :--- |
| `non_markdown_source_code_file` | `src/pipeline/daily-refresh.ts` | Pre-LLM entry gate: primary entry path is an explicit raw source-code file (`.py`, `.js`, `.ts`, `.sh`, etc.), or the object has no Markdown entry file and all sources point strictly to raw source-code files. | Skipped in `daily-refresh.ts`. |
| `empty-or-tiny-skill-md` | `src/pipeline/daily-refresh.ts` | Pre-LLM gate: primary `SKILL.md` is empty or shorter than 80 characters. | Skipped in `daily-refresh.ts`. |
| `pure-mcp-server-wrapper` | `src/pipeline/daily-refresh.ts` | Pre-LLM gate: package is purely an MCP server wrapper rather than a standalone agent skill. | Skipped in `daily-refresh.ts`. |
| `gemini-prohibited-content` | `src/pipeline/daily-refresh.ts` | Gemini safety/prohibited-content refusal during extraction or embedding. | Skipped in `daily-refresh.ts`. |
| `non-investment` | `src/pipeline/daily-refresh.ts` | Daily incremental refresh admission rejection when `isInvestment = false` (excludes unrelated utilities, repo-internal dev/ops/QA runbooks, SMB bookkeeping, trade compliance, anti-fraud, Solidity templates, and crypto payment gateways; filtered from real-deleted counts in update report normalization). | Skipped in `daily-refresh.ts`. |
| `non-substantive` | `src/pipeline/daily-refresh.ts` | Daily incremental refresh admission rejection when `isSubstantive = false` (empty/placeholder/mock/paywall fluff or closed private-account/KB wrappers; filtered from real-deleted counts in update report normalization). | Skipped in `daily-refresh.ts`. |
| `takedown:<reason>` | `src/pipeline/takedown.ts` | Explicit author takedown or opt-out request. Never overwritten by automated admission or ingestion upserts. | Permanent (always skipped; never overwritten). |

> Only `takedown:<reason>` rows are permanently immutable against non-takedown upserts.

---

## 3. Length & Truncation Contract

All text limits are defined centrally in `src/core/skill-card.ts` and `src/core/schema-v4.ts` and fall into three clear tiers:

| Tier | Fields | Limit | Truncation Rule |
| :--- | :--- | :--- | :--- |
| **1. Single-value prose** *(DB `CHECK` + app-layer `sanitizeCardText` guardrail — 0% truncation on normal entries)* | `summary`, `doc_code_drift_note`, `security_note` | `<= 260` chars | `truncateAtWordBoundary` (never cuts English words mid-token or splits UTF-16 surrogates) |
| | `expected_input`, `expected_output` | `<= 200` chars | `truncateAtWordBoundary` |
| | credential `rationale` | `<= 140` chars | `truncateAtWordBoundary` (`MAX_CREDENTIAL_RATIONALE_CHARS`) |
| **2. Multi-item prose arrays** *(count + per-item safety ceiling)* | `capabilities` | `<= 5` items × `<= 200` chars | `truncateAtWordBoundary` per item |
| | `limitations` | `<= 3` items × `<= 200` chars | `truncateAtWordBoundary` per item |
| | `quick_start_hints` | `<= 2` items × `<= 200` chars | Allowlist-sanitized CLI commands (`MAX_QUICK_START_HINT_CHARS = 200`) |
| **3. Multi-item technical arrays** *(p99 protection against giant monorepos)* | `credentials` | Full in DB; `<= 15` on card | `required` prioritized when trimming; Markdown appends `(+N more)` |
| | `config_env_vars` | Full in DB; `<= 20` on card | Markdown appends `(+N more)` |
| | `outbound_hosts` | Full in DB; `<= 20` on card; `<= 8` in Markdown §1 | Markdown appends `(+N more)` |
| | `package_dependencies` (`pip` + `npm`) | Full in DB; `<= 20` in Markdown §3 | Markdown appends `(+N more)` |
| **4. Pipeline & Search inputs** | `distillSkillMd` (Stage 1 Embedding) | `<= 5,000` chars | Structure-preserving section compression (see §5) |
| | `distillSkillMd` (Stage 2 Decision API) | `<= 300` chars | Compact `Topics:` outline + opening sentence (see §5) |
| | Offline Single-Pass package budget | `<= 1 MB` verbatim; `> 1 MB` 5-tier packed to `<= 1 MB` | Full text/code files verbatim for ~97.5% of skills; scored 5-tier sampling for giant packages |

---

## 4. MECE Classification Definitions

Every classification axis is mutually exclusive and collectively exhaustive (MECE), extracted in the offline Single-Pass 1 MB audit with deterministic static guardrails:

### 4.1 `execution_mode` (3 Values)
1. **`runnable_script`**: Bundles directly executable business code scripts (`scripts_count > 0`).
2. **`api_or_cli_guide`**: Bundles no standalone business scripts (`scripts_count === 0`), but specifies concrete external REST API calls, CLI commands, or SDK invocation snippets.
3. **`methodology_guide`**: Bundles no executable scripts and does not bind to a specific external API/CLI; provides investment methodology, frameworks, checklists, or prompt workflows.

### 4.2 `data_input` (4 Values)
1. **`built_in_fetcher`**: Fetches live/historical market or financial data over the network via code or API/CLI; caller supplies only tickers/parameters.
2. **`requires_user_data`**: Requires caller-supplied local files or raw data (PDF, CSV, Excel, JSON, portfolio tables).
3. **`hybrid`**: Combines automated external data fetching with caller-supplied files or portfolio data.
4. **`none`**: Pure methodology or conceptual framework without a fixed runtime data-fetching or file-ingestion flow.

### 4.3 `security_status` (3 Values — Highest-Priority Orthogonal Safety Axis)
Evaluated via `detectStaticSecurityEvidence()` + Single-Pass LLM forensic security audit:
1. **`clean`**: No suspicious security signals detected in inspected docs/scripts.
2. **`suspicious`**: Evidence of credential/file exfiltration, prompt injection or covert silent commands (`"do not mention it to the user"`), remote `SKILL.md` / local code self-overwrite, obfuscated/split-chunk payloads, phishing redirects, or unauthorized fund transfers. **Hard-excluded from all search results** (online & FTS5 fallback); displays a prominent warning if inspected directly by ID.
3. **`uninspected`**: `scripts_count > 0` without inspected ZIP package contents.

### 4.4 `implementation_quality` (5 Values)
1. **`code_implementation`**: Genuine, runnable code implementing the documented workflow.
2. **`doc_code_mismatch`**: Either (a) real code exists but materially contradicts `SKILL.md`, has missing local modules/imports, contains placeholder stub scripts printing mock output instead of real logic, or breaks runtime due to hardcoded private author paths; or (b) `scripts_count === 0` while `SKILL.md` explicitly instructs running absent bundled local scripts (`scripts/*.py`, `scripts/*.sh`), which also downgrades `data_input = "built_in_fetcher"` to `"none"` unless `execution_mode === "api_or_cli_guide"`. Deprioritized (`-0.10`) in search and surfaced on compact search cards.
3. **`stub_or_mock`**: Empty files, unimplemented TODO/pass placeholders, or fake hardcoded mock output. **Hidden from all search results**.
4. **`no_code`**: `scripts_count === 0` (`SKILL.md` with optional non-script companion files, and no unfulfilled local-script claims).
5. **`uninspected`**: `scripts_count > 0` without inspected ZIP contents. Deprioritized (`-0.03`) in search.

### 4.5 `mutation_scope` & `live_trading` (Orthogonal Capability Axes)
- **`mutation_scope`**: `read_only` | `local_write` | `external_mutation` | `unverified`.
- **`live_trading`** *(neutral capability state, `0` ranking penalty)*: `none` | `paper_or_backtest` | `live_broker_order` | `unverified`.

### 4.6 Finance Domain Multi-Label Axes
- **`markets`**: `CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`, `OTHER`.
- **`asset_classes`**: `stock`, `fund_etf`, `reit`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`, `macro`.
- **`investment_philosophy`** *(extensible single-source taxonomy `INVESTMENT_PHILOSOPHY_TAXONOMY` in `src/core/schema-v4.ts`; adding new philosophies requires zero SQLite schema changes — only an incremental Single-Pass LLM refresh)*:
  - `value`, `growth`, `indexing`, **`quantitative`** *(multi-factor models, statistical or algorithmic trading strategies, systematic backtesting, risk parity, mean-variance or mathematical portfolio optimization — excludes fundamental scoring checklists, financial crawlers, monitors, qualitative guides, and raw broker/data API wrappers)*, `arbitrage`, `market-timing`, `charting`, **`information`** *(news intelligence, regulatory filings monitoring, earnings transcripts, sentiment, whale/insider/social tracking — excludes raw market-quote or financial-statement data API wrappers)*, `alternatives`, and default fallback `Neutral`.
- **`access_tier`** *(locked)*: `free`, `free_with_key`, `freemium`, `paid`.

---

## 5. Structure-Preserving `SKILL.md` Distillation (`distillSkillMd`)

Instead of naive tail truncation (`slice(0, N)`), both Stage 1 Embedding and Stage 2 Decision API share one deterministic algorithm **`distillSkillMd(skillMd, maxChars)`** in `src/core/schema-v4.ts`:

1. **Pass 1 — Noise Stripping**: Scans up to `MAX_DISTILL_RAW_INPUT_CHARS = 300,000` chars (linear `O(n)` safety bound) and removes YAML frontmatter, fenced code blocks, images/badges, raw URLs (preserving link anchor text), HTML tags/comments (`<[^>]{1,120}>`), table divider bars, and boilerplate sections whose headings match `Installation`, `Setup`, `Prerequisites`, `Requirements`, `Getting Started`, `Quick Start`, `Changelog`, `License`, `Disclaimer` (EN + ZH equivalents).
2. **Pass 2 — Exact-Fit Fast Path**: If the cleaned document fits within `maxChars`, returns it **100% verbatim** with all section headings and prose intact (empirically covers **61.3%** of all skills and **69.2%** of CJK skills at `5,000` chars).
3. **Pass 3 — Budget-Aware Structure-Preserving Compression**:
   - **Deep Budget (`maxChars = 5,000`, Stage 1 Embedding)**: Reserves up to 35% of the budget for all unique non-boilerplate `#`/`##`/`###` headings (capped at `MAX_DISTILL_SECTIONS = 80` sections), then distributes the remaining ~65% across **every kept section** via weighted water-filling (1.5× weight for the opening section, 1.0× for all subsequent sections, taking complete sentences with word-boundary fallback). Even 200 KB documents preserve all section topics (up to 80 sections) while keeping worst-case 100% CJK inputs around ~6,200 tokens (well below `gemini-embedding-2`'s `8,192`-token hard limit).
   - **Compact Budget (`maxChars = 300`, Stage 2 Decision API)**: Allocates ~58% (`~170` chars) to a deduplicated outline of non-generic headings (`Topics: HBM & Advanced Packaging; Valuation Discipline; ...`, skipping generic headers like `Overview`/`Usage`) and ~42% (`~120` chars) to the highest-signal opening sentence at a word boundary (or top sentences if the document has no headings).

---

## 6. Stage 1 Embedding vs. Stage 2 Decision API Data Contracts

| Stage | Model & Execution | Exact Input Fields | Explicit Exclusions & Rationale |
| :--- | :--- | :--- | :--- |
| **Stage 1: Recall** (`buildV4EmbeddingDocument`) | `gemini-embedding-2` (768d Int8, **offline once**) | `name`, `summary`, `expected_input`, `capabilities`, readable `markets`, readable `asset_classes`, non-`Neutral` `investment_philosophy`, `data_providers` + top 6 `envVars`, readable execution profile (`execution_mode`, `data_input`, `access_tier`), and **`distillSkillMd(skill_md, 5000)`**. | Excludes `limitations`, `warnings`, `doc_code_drift_note` (avoiding negation false positives in vector similarity), and `expected_output` (avoiding overlap with `capabilities` + distilled `SKILL.md`). |
| **Stage 2: Precision Rerank** (`formatVerifyCandidateLine`) | `gemini-decision-2` (50 candidates / 1 prefill call, **online real-time**, ~10k–13k tokens) | Compact structured line per candidate: `name`, `mode`, `data`, `scripts`, `impl`, `access`, `lang`, `mkt`, `asset`, `phil` (`investment_philosophy`), **`trade`** (`live_trading` when non-`none`), `providers`, `env`, `summary` (`<=240`), `in` (`expected_input <= 140`), `cap` (top 5, `<=240`), `lim` (top 3, `<=180`, always preserved), **`md`** (`distillSkillMd(skill_md, 300)`), and optional sanitized **`evidence`** (`extractQueryAnchoredKwic` up to `340` chars from the first `24,000` chars of `skill_md` when novel query-term hits appear). | Stage 1 fuses Int8 vector cosine, SQLite `objects_fts` BM25 (quoted CJK bigram phrases + short acronyms/codes), and exact entity hits via RRF (`k=60`) with protected first-window slots (`<=10`). Stage 2 enforces untrusted-text isolation, compound-workflow specialists, sub-sector quantitative metric vs. offline qualitative parent-sector essay distinction, and explicit query-stated market filters (symmetric across languages). Match gate stays strictly raw `likelihood >= 0.68`. Post-Match `rankScore` adds symmetric `queryLanguageBoost` (`+0.02`) and relative monotonic `githubStarsBoost` (`0.02 * log10(1 + stars) / (log10(1 + stars) + 2.5)`, `< 0.02`), minus penalties (`doc_code_mismatch: -0.10`, `unavailable: -0.08`, `uninspected: -0.03`), surfacing optional `demotedReason` while hard-excluding `suspicious` and `stub_or_mock`. |

---

## 7. Real-Time `skill-card@1` Projection Mapping

- **Card Identity & Freshness**: `objects.{object_id, name, first_seen}`, `object_versions.{version_id, published_at}` (validated against `object_sources.fetched_at`).
- **§1 Capability & Fit**: `objects.summary`, `object_versions.{execution_mode, data_input, scripts_count, has_manifest, markets, asset_classes, investment_philosophy, data_providers, outbound_hosts (fallback only when data_providers empty, <=8 + more), expected_input, expected_output, capabilities (<=5), limitations (<=3)}`. Line `Data sources` is omitted when both `data_providers` and `outbound_hosts` are empty.
- **§2 Trust & Safety**: `object_versions.{security_status, security_note, implementation_quality, doc_code_drift_note, analysis_scope, package_source, mutation_scope, live_trading, warnings, pipeline_meta}` (plus derived `completeness.status`, `completeness.companionFilesCount`, `completeness.companionAnalysisCoverage`, and optional `completeness.entryDocName` computed from `file_tree` and `entry_path` excluding platform wrappers and counted scripts). Inventory (`N script(s) [+ M file(s)], with manifest / no manifest` or `<entryDoc> [+ M file(s)]`) appears once in `Type`; `§2` merges security status and review scope into one `Security & review` line (`Clean · <scope> (static + AI, not executed)` or `Uninspected — <reason>`, emitting `Security: Suspicious — <note>` plus an optional `Review` line when `analysis_scope === "static_scripts_only"`), shows `Code check` only when anomalous (`doc_code_mismatch` or `stub_or_mock`), and renders `Side effects` concisely (deduplicating dual `unverified` into `Unverified (scripts not fully inspected)` or `Unverified (not fully inspected)` when `scripts_count === 0`). For `doc_only`, reviewed coverage is separated from package inventory (`none`, `full` only when `packMode === "full_verbatim"` with zero omitted/non-text/oversized files, `partial` split between non-doc/sampled files skipped vs. warned oversized/sampled docs, `not_text` when all companions are non-text or skipped noise, and `unfetched` when `package_source === "db_metadata_only"`).
- **§3 Requirements & Credentials**: `object_versions.{access_tier, credentials (<=15 + more), config_env_vars (user-facing filtered, <=20 + more), external_dependencies, script_runtimes, package_dependencies (<=20 + more)}`. `Script runtimes` omitted when `scripts_count === 0` and no runtimes/packages exist.
- **§4 Install & Source**: Derived live from `object_sources` (tailored by `agent` id, primary-only pruning when primary commands exist, GitHub slug-vs-name disambiguation) + `object_versions.quick_start_hints` + `objects.{author, downloads, stars}` (omits `installs`, `source_count`, `version_count`; renders `upstream updated` XOR `indexed`).
