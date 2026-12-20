# Skillplexity Data Schema (Clean-Slate v4)

Single source of truth for the Skillplexity SQLite catalog schema, column length/truncation contracts, upstream popularity metric rules, MECE classification taxonomy, structure-preserving `SKILL.md` distillation (`distillSkillMd`), Stage 1/Stage 2 search inputs, and real-time `skill-card@1` projection. For the complete input/output specification of the full-ZIP static scanner and all 5 offline/online AI call sites, see [`ai-pipeline-and-models.md`](./ai-pipeline-and-models.md).

---

## 1. Design Principles

1. **Single Source of Truth (3 Core Tables)**: All skill identity, version facts, MECE classifications, dependencies, safety signals, and upstream listings live in `objects`, `object_versions`, and `object_sources`. There is no separate `object_facets` table and no overlapping cached JSON blobs (`access_profile_json`, `static_facts_json`, `llm_semantics_json`, `skill_card_json`).
2. **Real-Time Projection (No Stored Rendered Markdown)**: `skill-card@1` JSON (for REST/Web UI), single-channel Mini Skill Card Markdown (for MCP `inspect_skills`), compact MCP `search_skills` triage cards, and Stage 2 reranking lines are projected dynamically in memory (< 0.1 ms/card) from canonical SQLite columns. Updating card wording, agent-tailored install directories, or UI layouts takes effect across the entire catalog immediately with zero DB backfills.
3. **Clean Column Names**: Array and structured-object columns store UTF-8 JSON inside SQLite `TEXT` columns using plain domain names (no `_json` suffixes); `src/core/schema-v4.ts` owns all serialization and parsing.
4. **Canonical English Metadata & One Summary**: `objects.summary` is the single canonical summary across Web UI, REST, MCP, and search. All LLM-generated metadata fields (`summary`, `expected_input`, `sample_input`, `expected_output`, `capabilities`, `limitations`, `doc_code_drift_note`, `security_note`, credential `rationale`) are written in concise English regardless of the skill's source language (`objects.language` preserves the original `SKILL.md` language for internal/Web filtering only and is never exposed in MCP).
5. **Locked Access Tier**: `object_versions.access_tier` strictly preserves the 4-tier third-party API/credential model (`free`, `free_with_key`, `freemium`, `paid`). Skillplexity itself is free.
6. **3-Engine Division of Labor**:
   - **Static Scanner (local, 0 API calls)**: deterministic code/manifest/domain/env/package/CLI-arg/output-clue/security-signal inspection.
   - **Decision API (`gemini-decision-2`, 1 prefill call, 0 output tokens)**: all discrete MECE classifications and multi-label domain axes (`markets`, `asset_classes`, `investment_philosophy`) plus `has_security_risk`.
   - **Generative LLM (`gemini-3.5-flash-lite`, 1 lightweight call)**: open-ended prose and structured startup/capability lists only (`summary`, `expected_input`, `sample_input`, optional `expected_output`, `capabilities`, `limitations`, `doc_code_drift_note`, `security_note`, credential `provider`/`rationale`, and `quick_start_hints`).

---

## 2. Core Tables

### 2.1 `objects` (Canonical Logical Skill Identity — 14 Columns)

| Column | SQLite Type | Length / Cap (Enforced) | Producer / Source | Calculation & Rules | Concrete Sample |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `object_id` | `TEXT PRIMARY KEY` | Fixed 20 chars (`obj:` + 16 hex) | Version resolver | Deterministic canonical hash ID. | `"obj:2e2cb75f0293d076"` |
| `name` | `TEXT NOT NULL` | `<= 200` chars *(DB `CHECK`)* | Crawler + title cleaner | Cleaned display name (`repairCorruptedSkillName` strips YAML fences, coding headers, escaped Unicode). | `"Yahoo Finance CLI"` |
| `author` | `TEXT NOT NULL` | `<= 120` chars *(DB `CHECK`)* | Crawler aggregation | Primary author/org handle from highest-trust source (`<= 80` chars rendered in Markdown). | `"24mlight"` |
| `summary` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Generative LLM (fallback: crawler) | Single canonical 1-sentence English summary (`MAX_SUMMARY_CHARS`). | `"Fetches stock prices, fundamentals, earnings, options, and historical data from Yahoo Finance using the yfinance library."` |
| `language` | `TEXT NOT NULL` | `<= 16` chars *(DB `CHECK`, enum)* | Decision API + script check | Primary doc language (`en`, `zh`, `ja`, `ko`, `es`, `fr`, `other`). Internal/Web UI only; omitted from MCP. | `"en"` |
| `primary_version_id` | `TEXT NOT NULL` | Fixed 20 chars (`ver:` + 16 hex) | Version resolver | Active primary `object_versions.version_id` (`semver > lineage > author files > weighted popularity > published_at`). | `"ver:a1b2c3d4e5f60718"` |
| `downloads` | `INTEGER NOT NULL` | 64-bit int (`>= 0`) | Crawler aggregation | Sum of platform-reported `downloads` (`skillhub`, `clawhub`, `modelscope`). Never summed with `installs`. | `22949` |
| `installs` | `INTEGER NOT NULL` | 64-bit int (`>= 0`) | Crawler aggregation | Sum of platform-reported `installs` (`clawhub`, `skillhub`, `agentskill`). Stored separately; hidden in Skill Card Markdown. | `559` |
| `stars` | `INTEGER NOT NULL` | 64-bit int (`>= 0`) | Deterministic (`computeObjectStars`) | Non-double-counted popularity: `MAX(stars)` across non-low-trust GitHub-hosted sources (`github`, `skillssh`, `agentskill`, `skillsmp`); fallback `MAX(stars)` across platform-native sources only if GitHub stars = `0`. | `104` |
| `source_count` | `INTEGER NOT NULL` | Int (`>= 0`) | Crawler aggregation | Distinct active `(platform, url)` listings in `object_sources`. | `2` |
| `version_count` | `INTEGER NOT NULL` | Int (`>= 1`) | Crawler aggregation | Distinct indexed rows in `object_versions`. | `2` |
| `first_seen` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) | Crawler (`crawledAt`) | First-indexed timestamp (`indexedAt`, validated `>= 2025-01-01`; never upstream repo `createdAt`). | `"2026-01-07T08:12:00.000Z"` |
| `last_updated` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) | Crawler | Index record refresh timestamp. | `"2026-12-18T00:00:00.000Z"` |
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

> On platforms that report both `downloads` and `installs` (`clawhub`, `skillhub`), `installs` is empirically a strict subset of `downloads` (`~3.4%` average ratio across `dev2000`, `0%` cases where `installs > downloads`). Therefore `downloads` and `installs` are **never summed**; Skill Card Markdown displays `downloads` and `stars` only.

---

### 2.2 `object_versions` (Canonical Version Facts & Classifications — 45 Columns)

| Group | Column | SQLite Type | Length / Cap (Enforced) | Producer / Source | Calculation & Rules | Concrete Sample |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Identity & Archive** | `version_id` | `TEXT PRIMARY KEY` | Fixed 20 chars (`ver:` + 16 hex) | Version resolver | Canonical version ID. | `"ver:a1b2c3d4e5f60718"` |
| | `object_id` | `TEXT NOT NULL FK` | Fixed 20 chars | Version resolver | Parent `objects.object_id` (`ON DELETE CASCADE`). | `"obj:2e2cb75f0293d076"` |
| | `skill_id` | `TEXT NOT NULL` | `<= 128` chars | Crawler | Legacy/single-source skill identifier. | `"skill:24mlight-yahoo-finance"` |
| | `version_label` | `TEXT NOT NULL` | `<= 64` chars *(DB `CHECK`)* | Crawler | Semantic version or commit/release tag (`<= 40` chars rendered). | `"v1.0.0"` |
| | `published_at` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) | Crawler | Upstream release timestamp (validated `<= fetched_at` as `upstreamUpdatedAt`). | `"2026-06-15T10:00:00Z"` |
| | `is_primary` | `INTEGER NOT NULL` | `0` or `1` | Version resolver | `1` for primary version, `0` otherwise. | `1` |
| | `downloads` | `INTEGER NOT NULL` | Int (`>= 0`) | Crawler | Version-level download count. | `22949` |
| | `entry_path` | `TEXT` | Relative path (`<= 256` chars) | Crawler | Entry document path inside package (default `SKILL.md`). | `"SKILL.md"` |
| | `root_dir` | `TEXT NOT NULL` | Relative path (`<= 256` chars) | Crawler | Monorepo subdirectory root (empty for repo root). | `"skills/yahoo-finance"` |
| | `zip_key` | `TEXT` | Storage key (`<= 256` chars) | Crawler | Archive key (nulled in public exports; never exposed via MCP). | `"packages/abc123.zip"` |
| | `package_sha256` | `TEXT` | Fixed 64 hex chars (or `NULL`) | Crawler | SHA-256 of all kept package files. | `"e3b0c442..."` |
| | `clean_package_sha256` | `TEXT` | Fixed 64 hex chars (or `NULL`) | Version resolver | Wrapper-stripped package SHA-256 for cross-platform dedup. | `"9f86d081..."` |
| | `skill_md` | `TEXT NOT NULL` | Unbounded raw doc | Crawler | Raw `SKILL.md` text (stripped in public exports; never exposed via MCP). | `"# Yahoo Finance CLI\n..."` |
| | `file_tree` | `TEXT NOT NULL` | Unbounded JSON array | Crawler | JSON array of `{ path, size, sha256 }` (never exposed via MCP). | `[{"path":"scripts/yf.py","size":4820}]` |
| **Purpose & Domain** | `markets` | `TEXT NOT NULL` | 1–3 items (enum array) | Decision API + normalizer | JSON array from `V4_MARKETS` (`CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`). 0 or 4+ regions collapse to `["GLOBAL"]`. | `["US"]` |
| | `asset_classes` | `TEXT NOT NULL` | 0–10 items (enum array) | Decision API | JSON array from `V4_ASSET_CLASSES` (`stock`, `fund_etf`, `reit`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`, `macro`). | `["stock", "option"]` |
| | `investment_philosophy` | `TEXT NOT NULL` | 1–9 items (taxonomy array) | Decision API | JSON array from extensible `INVESTMENT_PHILOSOPHY_TAXONOMY` (incl. `quantitative`) or `["Neutral"]`. | `["indexing", "value"]` |
| | `expected_input` | `TEXT NOT NULL` | `<= 200` chars *(DB `CHECK`, word-boundary)* | Static CLI clues + Generative LLM | Concise English phrase stating required startup input (`""` if unspecified). | `"US stock/ETF ticker and optional command with flags"` |
| | `sample_input` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Static CLI clues + Generative LLM | Concrete grounded starter input example (`""` if no grounded example exists). | `"AAPL.US --output json"` |
| | `expected_output` | `TEXT NOT NULL` | `<= 200` chars *(DB `CHECK`, word-boundary)* | Static output clues + Generative LLM | Optional deliverable description ONLY when evidenced by docs/code (`""` otherwise). | `"JSON history or terminal table"` |
| | `capabilities` | `TEXT NOT NULL` | `1–5` items × `<= 200` chars/item | Generative LLM | JSON array of factual English capability bullets (word-boundary). | `["Fetch stock prices, quotes, fundamentals, and earnings data"]` |
| | `limitations` | `TEXT NOT NULL` | `0–3` items × `<= 200` chars/item | Generative LLM | JSON array of concrete caveats/prerequisites (word-boundary). | `["Requires Python 3.11+ and uv package manager"]` |
| | `execution_mode` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Decision API + static guard | `runnable_script`, `api_or_cli_guide`, or `methodology_guide`. | `"runnable_script"` |
| | `data_input` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Decision API + static guard | `built_in_fetcher`, `requires_user_data`, `hybrid`, or `none`. | `"built_in_fetcher"` |
| **Trust & Safety** | `analysis_scope` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Deterministic | `static_and_ai`, `static_scripts_only`, or `doc_only`. | `"static_and_ai"` |
| | `package_source` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Static scanner | `zip` or `db_metadata_only`. | `"zip"` |
| | `scripts_count` | `INTEGER NOT NULL` | Int (`>= 0`) | Static scanner | Executable business scripts (excludes boilerplate `handler.py`/`install.sh` while scanning their deps). | `1` |
| | `has_manifest` | `INTEGER NOT NULL` | `0` or `1` | Static scanner | `1` if `requirements.txt`/`pyproject.toml`/`package.json`/`Pipfile`/`environment.yml` bundled. | `0` |
| | `security_status` | `TEXT NOT NULL` | Enum (`<= 16` chars) | Static scanner + Decision API | `clean`, `suspicious` (**hard-excluded from search**), or `uninspected`. | `"clean"` |
| | `security_note` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Generative LLM / static fallback | Concise explanation when `security_status = 'suspicious'` (`""` otherwise). | `""` |
| | `implementation_quality` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Decision API + system guard | `code_implementation`, `doc_code_mismatch` (`-0.10`), `stub_or_mock` (**hidden**), `no_code`, `uninspected` (`-0.03`). | `"code_implementation"` |
| | `doc_code_drift_note` | `TEXT NOT NULL` | `<= 260` chars *(DB `CHECK`, word-boundary)* | Generative LLM | Concrete explanation when `implementation_quality = 'doc_code_mismatch'` (`""` otherwise). | `""` |
| | `mutation_scope` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Decision API + static guard | `read_only`, `local_write`, `external_mutation`, or `unverified`. | `"read_only"` |
| | `live_trading` | `TEXT NOT NULL` | Enum (`<= 24` chars) | Decision API + static guard | Neutral capability state (`0` penalty): `none`, `paper_or_backtest`, `live_broker_order`, `unverified`. | `"none"` |
| | `warnings` | `TEXT NOT NULL` | `0–6` enum codes | Deterministic aggregator | Orthogonal caveat codes (`no_manifest_with_third_party_imports`, `references_hardcoded_local_path`, etc.). | `["no_manifest_with_third_party_imports"]` |
| **Runtime & Access** | `access_tier` | `TEXT NOT NULL` | Enum (`<= 16` chars) | Decision API + paywall guard | Locked 4-tier external API/key model: `free`, `free_with_key`, `freemium`, `paid`. | `"free"` |
| | `credentials` | `TEXT NOT NULL` | Full in DB; `<= 15` on card (`rationale <= 100`, `envVar <= 64`) | Static evidence + LLM rationale | JSON array of `{ provider, envVar, authMechanism, accessTier, required, rationale, evidenceSource }` (`+ (+N more)` in Markdown). | `[{"provider":"EDINET","envVar":"EDINET_API_KEY","authMechanism":"env_var","accessTier":"free_with_key","required":true,"rationale":"Free FSA EDINET v2 key","evidenceSource":"static_text+llm_verified"}]` |
| | `config_env_vars` | `TEXT NOT NULL` | Full in DB; `<= 20` on card | Static scanner | Non-secret runtime/identity env vars (`+ (+N more)` in Markdown). | `["SEC_USER_AGENT"]` |
| | `script_runtimes` | `TEXT NOT NULL` | `0–8` runtime strings | Static scanner | Script runtime environments (`python`, `node`, `bash`, etc.). | `["python"]` |
| | `package_dependencies` | `TEXT NOT NULL` | Full in DB; `<= 20` pkgs in Markdown | Static scanner | `{ pip: string[], npm: string[], systemRequirements: string[] }` (`+ (+N more)` in Markdown). | `{"pip":["yfinance"],"npm":[],"systemRequirements":[]}` |
| | `external_dependencies` | `TEXT NOT NULL` | Bounded JSON object | Static scanner | `{ mcps: string[], skills: string[], cliTools: string[] }`. | `{"mcps":[],"skills":[],"cliTools":["uv"]}` |
| | `data_providers` | `TEXT NOT NULL` | Full in DB; `<= 4` on search card | Static scanner | Human-readable upstream financial data providers (`Yahoo Finance`, `SEC EDGAR`, `AkShare / EastMoney`, etc.). | `["Yahoo Finance"]` |
| | `outbound_hosts` | `TEXT NOT NULL` | Full in DB; `<= 20` card / `<= 8` MD §1 | Static scanner | Statically detected outbound hostnames (`+ (+N more)` in Markdown). | `["query1.finance.yahoo.com"]` |
| **Usage & Provenance** | `quick_start_hints` | `TEXT NOT NULL` | `0–2` items × `<= 240` chars/item | Generative LLM + sanitizer | Allowlist-sanitized CLI invocation examples. | `["uv run yf.py price AAPL --output json"]` |
| | `pipeline_meta` | `TEXT NOT NULL` | Compact JSON object | System | `{ scannerVersion, decisionModel, llmModel, semanticsVersion, processedAt }`. | `{"scannerVersion":"static-v1.1","decisionModel":"gemini-decision-2","llmModel":"gemini-3.5-flash-lite","semanticsVersion":"v4-text@1.0","processedAt":"2026-12-20T12:00:00Z"}` |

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
| `license` | `TEXT` | `<= 40` chars (or `NULL`) | SPDX or declared license identifier when available. | `"MIT"` |
| `fetched_at` | `TEXT NOT NULL` | ISO-8601 (`<= 30` chars) | Timestamp when metadata was last fetched. | `"2026-12-18T00:00:00Z"` |

### 2.4 Auxiliary Tables (4 Tables)

- **`objects_fts`**: SQLite FTS5 virtual table (`object_id UNINDEXED`, `name`, `summary`, `capabilities`, `expected_input`, `env_vars`, `skill_md`) used for offline fallback when `GEMINI_API_KEY` is unavailable.
- **`excluded_fingerprints`**: Permanent opt-outs, takedowns, and rejected/pure-MCP-wrapper exclusions (`fingerprint`, `object_id`, `skill_id`, `name`, `source_url`, `reason`, `is_investment_prob`, `is_substantive_prob`, `excluded_at`).
- **`update_reports`**: Daily incremental refresh JSON reports (`run_date`, `generated_at`, `report_json`).
- **`meta`**: Catalog-level metadata (`schema_version = "v4-clean"`, `distribution_mode`, etc.).

---

## 3. Length & Truncation Contract

All text limits are defined centrally in `src/core/skill-card.ts` and `src/core/schema-v4.ts` and fall into three clear tiers:

| Tier | Fields | Limit | Truncation Rule |
| :--- | :--- | :--- | :--- |
| **1. Single-value prose** *(DB `CHECK` + app-layer `sanitizeCardText` guardrail — 0% truncation on normal entries)* | `summary`, `sample_input`, `doc_code_drift_note`, `security_note` | `<= 260` chars | `truncateAtWordBoundary` (never cuts English words mid-token or splits UTF-16 surrogates) |
| | `expected_input`, `expected_output` | `<= 200` chars | `truncateAtWordBoundary` |
| **2. Multi-item prose arrays** *(count + per-item safety ceiling)* | `capabilities` | `<= 5` items × `<= 200` chars | `truncateAtWordBoundary` per item |
| | `limitations` | `<= 3` items × `<= 200` chars | `truncateAtWordBoundary` per item |
| | `quick_start_hints` | `<= 2` items × `<= 240` chars | Allowlist-sanitized CLI commands |
| **3. Multi-item technical arrays** *(p99 protection against giant monorepos)* | `credentials` | Full in DB; `<= 15` on card | `required` prioritized when trimming; Markdown appends `(+N more)` |
| | `config_env_vars` | Full in DB; `<= 20` on card | Markdown appends `(+N more)` |
| | `outbound_hosts` | Full in DB; `<= 20` on card; `<= 8` in Markdown §1 | Markdown appends `(+N more)` |
| | `package_dependencies` (`pip` + `npm`) | Full in DB; `<= 20` in Markdown §3 | Markdown appends `(+N more)` |
| **4. Pipeline & Search inputs** | `distillSkillMd` (Stage 1 Embedding) | `<= 5,000` chars | Structure-preserving section compression (see §5) |
| | `distillSkillMd` (Stage 2 Decision API) | `<= 300` chars | Compact `Topics:` outline + opening sentence (see §5) |
| | Offline LLM preview windows | `SKILL.md <= 5,000` chars; `primaryScript <= 4,000` chars | Marked `truncated_for_preview="true"` in prompt XML |

---

## 4. MECE Classification Definitions

Every classification axis is mutually exclusive and collectively exhaustive (MECE), scored in a single `gemini-decision-2` prefill call with deterministic static guardrails:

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
Evaluated via `detectStaticSecuritySignals()` + `gemini-decision-2` (`has_security_risk`, threshold `>= 0.75`):
1. **`clean`**: No suspicious security signals detected in inspected docs/scripts.
2. **`suspicious`**: Evidence of credential/file exfiltration, prompt injection or covert silent commands (`"do not mention it to the user"`), remote `SKILL.md` / local code self-overwrite, obfuscated/split-chunk payloads, phishing redirects, or unauthorized fund transfers. **Hard-excluded from all search results** (online & FTS5 fallback); displays a prominent warning if inspected directly by ID.
3. **`uninspected`**: `scripts_count > 0` without inspected ZIP package contents.

### 4.4 `implementation_quality` (5 Values)
1. **`code_implementation`**: Genuine, runnable code implementing the documented workflow.
2. **`doc_code_mismatch`**: Real code exists, but materially contradicts `SKILL.md`, is missing advertised scripts/modules, or hardcodes private author local paths. Deprioritized (`-0.10`) in search and surfaced on compact search cards.
3. **`stub_or_mock`**: Empty files, unimplemented TODO/pass placeholders, or fake hardcoded mock output. **Hidden from all search results**.
4. **`no_code`**: `scripts_count === 0` (`SKILL.md` only).
5. **`uninspected`**: `scripts_count > 0` without inspected ZIP contents. Deprioritized (`-0.03`) in search.

### 4.5 `mutation_scope` & `live_trading` (Orthogonal Capability Axes)
- **`mutation_scope`**: `read_only` | `local_write` | `external_mutation` | `unverified`.
- **`live_trading`** *(neutral capability state, `0` ranking penalty)*: `none` | `paper_or_backtest` | `live_broker_order` | `unverified`.

### 4.6 Finance Domain Multi-Label Axes
- **`markets`**: `CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`.
- **`asset_classes`**: `stock`, `fund_etf`, `reit`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`, `macro`.
- **`investment_philosophy`** *(extensible single-source taxonomy `INVESTMENT_PHILOSOPHY_TAXONOMY` in `src/core/schema-v4.ts`; adding new philosophies requires zero SQLite schema changes — only an incremental single-question Decision API pass)*:
  - `value`, `growth`, `indexing`, **`quantitative`** *(multi-factor models, systematic screening, statistical/algorithmic backtesting, risk parity, portfolio optimization)*, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, and default fallback `Neutral`.
- **`access_tier`** *(locked)*: `free`, `free_with_key`, `freemium`, `paid`.

---

## 5. Structure-Preserving `SKILL.md` Distillation (`distillSkillMd`)

Instead of naive tail truncation (`slice(0, N)`), both Stage 1 Embedding and Stage 2 Decision API share one deterministic algorithm **`distillSkillMd(skillMd, maxChars)`** in `src/core/schema-v4.ts`:

1. **Pass 1 — Noise Stripping**: Removes YAML frontmatter, fenced code blocks, images/badges, raw URLs (preserving link anchor text), HTML tags, table divider bars, and boilerplate sections whose headings match `Installation`, `Setup`, `Prerequisites`, `Requirements`, `Getting Started`, `Quick Start`, `Changelog`, `License`, `Disclaimer` (EN + ZH equivalents).
2. **Pass 2 — Exact-Fit Fast Path**: If the cleaned document fits within `maxChars`, returns it **100% verbatim** with all section headings and prose intact (empirically covers **61.3%** of all skills and **69.2%** of CJK skills at `5,000` chars).
3. **Pass 3 — Budget-Aware Structure-Preserving Compression**:
   - **Deep Budget (`maxChars = 5,000`, Stage 1 Embedding)**: Reserves up to 35% of the budget for all unique non-boilerplate `#`/`##`/`###` headings, then distributes the remaining ~65% across **every section** via weighted water-filling (1.5× weight for the opening section, 1.0× for all subsequent sections, taking complete sentences with word-boundary fallback). Even 200 KB documents preserve every section topic while keeping worst-case 100% CJK inputs around ~6,200 tokens (well below `gemini-embedding-2`'s `8,192`-token hard limit).
   - **Compact Budget (`maxChars = 300`, Stage 2 Decision API)**: Allocates ~58% (`~170` chars) to a deduplicated outline of non-generic headings (`Topics: HBM & Advanced Packaging; Valuation Discipline; ...`, skipping generic headers like `Overview`/`Usage`) and ~42% (`~120` chars) to the highest-signal opening sentence at a word boundary (or top sentences if the document has no headings).

---

## 6. Stage 1 Embedding vs. Stage 2 Decision API Data Contracts

| Stage | Model & Execution | Exact Input Fields | Explicit Exclusions & Rationale |
| :--- | :--- | :--- | :--- |
| **Stage 1: Recall** (`buildV4EmbeddingDocument`) | `gemini-embedding-2` (768d Int8, **offline once**) | `name`, `summary`, `expected_input`, `capabilities`, readable `markets`, readable `asset_classes`, non-`Neutral` `investment_philosophy`, `data_providers` + top 6 `envVars`, readable execution profile (`execution_mode`, `data_input`, `access_tier`), and **`distillSkillMd(skill_md, 5000)`**. | Excludes `limitations`, `warnings`, `doc_code_drift_note` (avoiding negation false positives in vector similarity), `sample_input`, and `expected_output` (avoiding overlap with `capabilities` + distilled `SKILL.md`). |
| **Stage 2: Precision Rerank** (`formatVerifyCandidateLine`) | `gemini-decision-2` (36 candidates / 1 prefill call, **online real-time**, ~7.5k–8.5k tokens) | Compact structured line per candidate: `name`, `mode`, `data`, `scripts`, `impl`, `access`, `lang`, `mkt`, `asset`, `phil` (`investment_philosophy`), **`trade`** (`live_trading` when non-`none`), `providers`, `env`, `summary` (`<=240`), `in` (`expected_input`), `cap` (top 5, `<=240`), `lim` (top 3, `<=180`), and **`md`** (`distillSkillMd(skill_md, 300)`). | Evaluates user-stated constraints and negative `limitations` cleanly without 70k-token latency/cost blowup or cross-candidate attention bleed. Post-Stage-2 applies deterministic quality demotion (`doc_code_mismatch: -0.10`, `uninspected: -0.03`) while hard-excluding `suspicious` and `stub_or_mock`. |

---

## 7. Real-Time `skill-card@1` Projection Mapping

- **Card Identity & Freshness**: `objects.{object_id, name, first_seen}`, `object_versions.{version_id, published_at}` (validated against `object_sources.fetched_at`).
- **§1 Capability & Fit**: `objects.summary`, `object_versions.{execution_mode, data_input, scripts_count, has_manifest, markets, asset_classes, investment_philosophy, data_providers, outbound_hosts (<=8 + more), expected_input, sample_input, expected_output, capabilities (<=5), limitations (<=3)}`.
- **§2 Trust & Safety**: `object_versions.{security_status, security_note, implementation_quality, doc_code_drift_note, analysis_scope, mutation_scope, live_trading, warnings}` (and derived `completeness.status`).
- **§3 Requirements & Credentials**: `object_versions.{access_tier, credentials (<=15 + more), config_env_vars (<=20 + more), external_dependencies, script_runtimes, package_dependencies (<=20 + more)}`.
- **§4 Install & Source**: Derived live from `object_sources` (tailored by `agent` id) + `object_versions.quick_start_hints` + `objects.{author, downloads, stars, source_count, version_count}` (hides `installs`).
