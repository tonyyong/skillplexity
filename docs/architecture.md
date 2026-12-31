# Skillplexity Architecture

Skillplexity is a lightweight, high-precision indexing, classification, hybrid search, and agent-discovery platform for investment-domain AI agent skills. It runs on **Node.js 24+** built-in `node:sqlite` + native `fetch`, with minimal runtime npm dependencies (`hono`, `fflate`, `tsx`, and `@modelcontextprotocol/sdk`).

---

## 1. System Panorama

```mermaid
flowchart LR
  subgraph Sources["Upstream Public Sources"]
    GH["GitHub Repositories & Topics (6 Languages)"]
    SH["SkillHub (Multi-Category + Search)"]
    CH["ClawHub (Cursor + Search)"]
    MS["ModelScope Skills Center"]
    SSH["skills.sh Sitemaps"]
    AS["agentskill.sh"]
  end

  subgraph Pipeline["Daily Incremental Pipeline (CLI / Scheduler)"]
    CRAWL["6 Crawlers (Markdown Entry Gate) + Metadata Refresh + Package Backfill (8 Stages)"]
    STAGING[("crawl-staging.db (Local Staging)")]
    RESOLVE["2-Step Cross-Platform Identity & Version Resolver"]
    LLM["Clean-Slate v4 Single-Pass 1 MB LLM (glm-5.3-flash Low / Gemini fallback)"]
    EMBED["Gemini Embedding 2 (768d Int8, distillSkillMd 5000)"]
  end

  subgraph Storage["Unified Storage"]
    DB[("Clean-Slate v4 SQLite (Single SQLite + FTS5 + Int8 Vectors)")]
    OBJ[("Optional Object Storage (Private Self-Hosted Only)")]
  end

  subgraph Runtime["Stateless HTTP Server (Docker / Container Host)"]
    BRIDGE["Node HTTP Bridge (AbortSignal + x-forwarded-proto + Body Cap)"]
    LIMIT["Shared Ingress & Provider-Probe Rate Limiter"]
    API["Hono API (/api/objects/*, /objects/*, /browse, /skills/*)"]
    INSTALL["Install Resolver (Canonical Lookup + Fixed-Origin Probes + 5m Cache)"]
    MCP["Streamable HTTP MCP Server (/mcp: search_skills, inspect_skills)"]
    SEARCH["2-Stage Hybrid Search (Vector + FTS5 RRF + Protected Slots -> Decision API + KWIC)"]
    SPA["Vanilla Bilingual Web SPA (EN/ZH, 1-Request Structured Skill Card)"]
  end

  subgraph Consumers["Clients & Downstream Services"]
    WEB["skillplexity.com (Browser Users)"]
    AGENTS["AI Coding Agents & CLI (Codex, Claude Code, OpenClaw via MCP / REST / CLI)"]
    EVAL["Downstream Evaluation Integrations (Compat Endpoints)"]
  end

  Sources --> CRAWL --> STAGING --> RESOLVE
  RESOLVE --> LLM
  LLM --> EMBED
  LLM --> DB
  EMBED --> DB
  RESOLVE -.->|"Optional private sync"| OBJ

  DB --> API
  DB --> INSTALL
  OBJ -.->|"Optional companion file inspection (ENABLE_FILE_INSPECTION)"| API
  BRIDGE --> LIMIT --> API
  LIMIT --> MCP
  API --> SEARCH
  API --> INSTALL
  API --> SPA
  MCP --> SEARCH
  INSTALL -.->|"REST /install only: fixed-origin metadata checks (GitHub / ClawHub)"| Sources
  WEB --> BRIDGE
  AGENTS --> BRIDGE
  EVAL --> BRIDGE
```

### Design Principles

* **Single Canonical Origin**: Serves the web UI, Skill Lab REST API (`/api/objects/*`), compatibility endpoints (`/objects/*`, `/browse`, `/skills/*`), and remote MCP (`/mcp`) from one canonical HTTPS origin (edge reverse proxies should use `308` permanent redirects on alternate hostnames to preserve `POST /mcp` bodies and query strings).
* **Single-SQLite Source of Truth (Clean-Slate v4)**: One normalized SQLite database (`objects`, `object_versions`, `object_sources`, `skill_aliases`, `objects_fts`, `excluded_fingerprints`, `update_reports`, `meta`) stores canonical skill identity (including `downloads`, `installs`, and non-double-counted `stars`), MECE classifications, startup IO fields (`expected_input`, `expected_output`), safety signals, FTS5 full-text index, and Int8-quantized 768d embeddings. `skill-card@1` JSON (embedded on `GET /api/objects/:objectId` for the 1-request Web Detail page) and single-channel Mini Skill Card Markdown (MCP `inspect_skills`) are projected dynamically at read time (< 0.1 ms/card) with zero duplicate cached blobs.
* **Web SPA Architecture (`web/`)**: Hash-routed (`#/`, `#/object/:id`, `#/object/:id/:versionId`, `#/skill/:legacyId`, `#/connect`, `#/install` alias, `#/updates`), auto-localizes EN/ZH (`localStorage` keys `ss-ui-lang`, `ss-theme`), filters by v4 `executionMode` and `investmentPhilosophy`, displays canonical `stars` + `downloads` (never `installs`), renders localized 4-section structured `skill-card@1` cards with safety/quality warning banners (disabling install copy for `suspicious`), and consumes server-projected `skillCard.install.methods` directly.
* **Primary-Doc Preview & Storage Isolation**: Public deployments serve only the primary skill document (`object_versions.skill_md` / `entry_path`) and read-only package directory inventory (`file_tree`) directly from SQLite — never streaming or unzipping third-party companion files from storage unless `ENABLE_FILE_INSPECTION=true` is explicitly configured. Non-primary `/skills/:id/file` paths fail closed (`403`) before any object-storage read or ZIP extraction.
* **Single-Pass Offline Ingestion + 2-Stage Online Gemini Search (Zero Legacy AI SDKs)**: Offline Clean-Slate v4 ingestion (`src/pipeline/daily-refresh.ts`, `src/core/single-pass-extractor.ts`) pairs the local Full-ZIP static scanner and deterministic `detectSkillLanguage()` with a pluggable Single-Pass 1 MB LLM (`glm-5.3-flash` Low default, `thinking: disabled`, `temperature: 0`; or `--provider gemini` fallback) plus `gemini-embedding-2` (`v1beta`, 768d -> 772-byte Int8 BLOB over structured header + `distillSkillMd(skill_md, 5000)`). Online search uses `gemini-embedding-2` Stage 1 recall + `gemini-decision-2` (`v1beta/decisions`, zero output tokens) for Stage 2 precision reranking and abstention (plus rare version-lineage resolution). See [`ai-pipeline-and-models.md`](./ai-pipeline-and-models.md) for the complete input/output specification.
* **Zero-DB Structured Access Telemetry & Issue Reporting**: `src/server/telemetry.ts` emits single-line structured JSON events (`logType: "skillplexity_event"`) to `stdout` (and optional `TELEMETRY_LOG_PATH`) across Web SPA (`POST /api/events` + `X-Skillplexity-Channel: web`), CLI (`skillplexity-cli`), REST API, and Remote MCP (`/mcp`) without writing to the read-only SQLite image. Events include `requestId`, redacted `userAgent`, strictly validated optional `X-Skillplexity-Trace` correlation tag, MCP `clientInfo`/`mcpSessionHash`/`mcpProtocolVersion`, search diagnostics (`searchEngine`, `cacheHit`, `queryLang`, `poolSize`, `stage1Ms`, optional `stage1EmbedMs`/`stage1FtsMs`, `stage2Ms`, `decisionCalls`, `decisionInputTokens`, optional cold-start `warmupMs`/`warmupDbMs`/`warmupMapMs`/`warmupEngineMs`/`warmupSource`, `fallbackReason`, `ftsEmptyTokens`), and bounded response payloads (`<= 180 KB` per log line, `responseTruncated: true` when trimmed) for debugging without altering client responses. Sensitive HTTP headers (`Authorization`, `Cookie`, raw client IP, raw `Mcp-Session-Id`) are omitted or SHA-256 hashed, IP-literal referers and trace tags are dropped, and free-text fields (`userAgent`, queries, URLs, commands, and response payloads) undergo best-effort secret/IP redaction. Skill detail pages include a structured bilingual "Report issue" panel that records the report category and opens a pre-filled GitHub Issue form.

---

## 2. Two-Stage Hybrid Search & Lazy Long-Tail Pagination

```mermaid
sequenceDiagram
  autonumber
  participant U as Browser / REST / MCP Client
  participant S as Hono API (/api/objects/search, /objects/search, /mcp)
  participant SQL as SQLite (FTS5 + Int8 Cosine)
  participant LRU as Session Pool Cache (5 min TTL)
  participant G as Gemini Decisions API

  U->>S: GET /api/objects/search?q=...&market=...&accessTier=...&page=1
  alt Empty query (Browse Mode)
    S->>SQL: Covering-index SQL LIMIT/OFFSET (idx_v4_objects_browse_dl + idx_v4_versions_browse_cover) + single-page hydration (<= 100 IDs)
    SQL-->>S: Exact total + Page rows
    S-->>U: 200 JSON (mode: browse)
  else Keyword / Semantic Query (Hybrid Mode)
    S->>LRU: Lookup normalized (query + filters) session
    alt Cache miss (Stage 1 Recall, < 5 ms local + 1 embed call)
      S->>SQL: In-memory filter (executionMode, Market, Asset, Philosophy, Access Tier, Language, UpdatedWithin)
      S->>SQL: 768d Int8 cosine similarity (floor >= 0.42) + SQLite FTS5 BM25 (quoted CJK phrases & short acronyms) + entity RRF (k=60) + protected first-window slots (<=10)
      S->>LRU: RRF-fused pool P (up to 500, protected lexical/entity slots in Window 1)
    end
    loop Until enough verified hits for requested page or pool exhausted
      S->>G: Stage 2 Verify next 50-candidate window (single prefill call + sanitized KWIC evidence, 0 output tokens)
      G-->>S: Calibrated relevance probabilities (threshold >= 0.68, strict asset-class exclusion)
      S->>LRU: Append survivors to verified list
    end
    alt Window 1 has 0 survivors
      S-->>U: 200 JSON (abstained: true, data: [])
    else Verified page ready
      S-->>U: 200 JSON (data, likelihood, hasMore, stage1Ms, stage2Ms)
    end
  end
```

### Why This Solves Both Precision and Long-Tail Recall

* **No Unstructured Code Noise**: Only deduplicated structured fields (`name`, `summary`, `expected_input`, `capabilities`, readable `markets`/`asset_classes`/`investment_philosophy`, `data_providers`, `env_vars`, execution profile) and structure-preserving distilled `SKILL.md` (`distillSkillMd(skill_md, 5000)`) are embedded — raw Python/JS helper files and install boilerplate are never dumped into the search index.
* **Generalized Hybrid Vector + FTS5 RRF Recall with Protected First-Window Slots**: Online Stage 1 lazily warms a lean in-memory index — preferring the checksum-verified sequential binary sidecar `<dbPath>.warmup.bin` (`src/core/search-warmup.ts`, written at the end of `daily-refresh.ts`, rebuilt by `sync-interfaces.ts` and standalone `repair-sources.ts` after mutations, invalidated by `takedown.ts`, matched against `meta.search_warmup_stamp`, and overlapping the cold-start `gemini-embedding-2` query call with index warmup via `precomputedQueryVec`, while `src/server/index.ts` asynchronously pre-touches `objects_fts` shadow tables via `preTouchObjectsFts` right after listen to cut cold-start FTS read latency), and automatically falling back on miss/mismatch/corruption to B-tree keyset seeks (`o.rowid > ?`) and the index-only covering index `idx_v4_versions_search_lean` (deferring `expected_input`, `capabilities`, `limitations`, and `skill_md` strictly to the Stage-2 50-candidate hydration window, with selective `skill_md` head fallback only when `needsSkillMdNameRepair(o.name)` triggers), then fuses multilingual `gemini-embedding-2` Int8 cosine ranks (`cosine >= 0.42`), SQLite `objects_fts` BM25 ranks (up to `150` hits via `buildFtsMatchExpression()`, which combines quoted CJK bigram phrases, non-stop bigrams, and short uppercase acronyms/codes over the `24,000`-char private `skill_md` + `data_providers` index), and exact structured-entity matches via Reciprocal Rank Fusion (`rrfK = 60`), while hard-excluding `security_status = 'suspicious'` and `implementation_quality = 'stub_or_mock'`. Up to `10` (`20%` of `windowSize`) protected first-window slots ensure high-signal lexical/entity specialists outside the top-50 vector ranks still enter Stage 2 Window 1 without displacing other lexical hits or expanding Decision call budgets.
* **Progressive Lazy Verification & Query-Anchored KWIC Grounding**: Page 1 verifies the top window (50 candidates) from the 500-item recall pool in a single `gemini-decision-2` prefill call (~10k–13k tokens, 0 output tokens). Stage 2 formats compact high-signal card facts (`mode`, `data`, `scripts`, `impl`, `access`, `lang`, `mkt`, `asset`, `phil`, `trade`, `providers`, `env`, `summary`, `in`, top-5 `cap`, top-3 `lim` always preserved, `md:` from `distillSkillMd(skill_md, 300)`, plus optional sanitized `evidence: "..."` from `extractQueryAnchoredKwic()` batch-loaded over `substr(skill_md, 1, 24000)` only for the active 50-candidate window when novel query terms appear in original text) with explicit untrusted-text isolation so `gemini-decision-2` evaluates compound-workflow specialists, sub-sector quantitative metrics vs. qualitative parent-sector essays, explicit query-stated market filters, and negative `limitations`. Match gating uses raw `likelihood >= 0.68` exclusively. Additional windows are fetched progressively while `verified.length < neededEnd` (capped at `3` Decision calls per search; if Window 1 returns `0` survivors, it abstains immediately unless at least one near match scores `>= 0.40`, in which case it probes Window 2 once and keeps the best merged `nearMatches`; on a later window with `0` survivors, it stops early only when `decisionCalls >= 2`, `verified.length >= min(3, neededEnd)`, or the pool is exhausted). Post-Match ordering computes `rankScore = likelihood + queryLanguageBoost (+0.02) + githubStarsBoost (0.02 * log10(1 + stars) / (log10(1 + stars) + 2.5), < 0.02) - penalties (doc_code_mismatch -0.10, unavailable -0.08, uninspected -0.03)` while preserving raw `likelihood` and exposing optional `demotedReason`. Verified results are then passed through a conservative similarity-and-compatibility deduplication heuristic (`deduplicateSearchHits`: folds lower-ranked hits when folded names match exactly at cosine `>= 0.92` or contain each other at cosine `>= 0.96`, and execution mode, data input, access tier, live-trading state, implementation quality, markets, asset classes, and data providers agree) followed by intent-aware page-chunk service and skill-family diversification (`diversifySearchHitsByProvider` + `deriveServiceDiversityKey` + `deriveNameFamilyKey` + `computeCorpusGenericNameTokens`: derives both a confidence-weighted canonical service key — single `dataProviders`, single non-infra `outboundHosts`, single specific credential `envVars` prefix, or conservative non-generic leading ASCII/CJK brand names, max `3` per `pageSize` chunk — and an orthogonal non-generic skill name-family key — standalone/versioned or separator-delimited ASCII/CJK brand tokens including `.` suffixes, max `2` per `pageSize` chunk, automatically filtering high-DF generic domain words via provider-guarded corpus document frequency while preserving prolific platform brands such as `Polymarket` — never capping multi-service/conflicting-signal aggregators or generic CJK/English titles, relaxing the provider cap before the family cap when backfilling unfilled chunk slots so pages are never underfilled, automatically relaxing each cap when the query explicitly names that service or family via `isServiceExplicitlyRequested`, and preserving committed pagination pages and partial-page counts atomically under `activeSession.lock`; session cache keys include `pageSize`). On abstention (`0` survivors after Window 1 or a single `>= 0.40` near-match Window 2 probe), top sub-threshold `nearMatches` + `abstentionHint` are returned on page 1, and `abstained: true` is preserved consistently on cached pages `>= 2` (and in FTS5 fallback when `total === 0`).
* **Offline Fallback**: If `GEMINI_API_KEY` is unset or temporarily unavailable, search automatically degrades to filtered SQLite FTS5 BM25 ranking using the shared `buildFtsMatchExpression()` builder (still hard-excluding `suspicious` and `stub_or_mock`; `tokenizeForFts` keeps technical ASCII identifiers intact while splitting CJK runs into overlapping bigrams with zero native SQLite extensions).

---

## 3. Classification & 4-Tier Access Model (Clean-Slate v4 Single-Pass)

Clean-Slate v4 (`src/pipeline/daily-refresh.ts`) uses a deterministic Stage 0 full-ZIP static scanner + `detectSkillLanguage()` paired with a Single-Pass 1 MB LLM (`glm-5.3-flash` Low default / Gemini `gemini-3.5-flash-lite` fallback, 22 JSON keys). See [`ai-pipeline-and-models.md`](./ai-pipeline-and-models.md) for the exact prompt/guardrail specification and [`data-schema.md`](./data-schema.md) for column definitions.

```mermaid
flowchart TD
  IN["Stage 0: Full-ZIP Static Scan + Language Detect + <=1 MB Packer"]
  GATE{"Pre-LLM Entry Gates: non-raw-code entry, valid local archive, >=80 chars & non-MCP-wrapper"}
  EXCL["Record in excluded_fingerprints"]
  LLM["Single-Pass 1 MB LLM (22 JSON keys)"]
  ADM{"Admission Gate: isInvestment AND isSubstantive"}
  GUARD["Deterministic Post-Guardrails + computeAccessTier6Cell()"]
  STORE["UPSERT into objects + object_versions + object_sources + objects_fts"]

  IN --> GATE
  GATE -->|No| EXCL
  GATE -->|Yes| LLM --> ADM
  ADM -->|No| EXCL
  ADM -->|Yes| GUARD --> STORE
```

### Unified 4-Tier External Access Tier Matrix (`computeAccessTier6Cell`)

Skillplexity itself is completely free; `accessTier` describes only what **external third-party API keys, accounts, or paid data plans** a skill relies on. Clean-Slate v4 maps `credentialRequirement` (`none | optional | required`) × `serviceTier` (`free | freemium | paid`) deterministically via `computeAccessTier6Cell()` (plus static paywall guard, which always forces `paid`, and `upgradeAccessTierFromCredentials()`, which upgrades the tier to at least `free_with_key` or the credential's higher tier whenever a required credential is present):

| Credential Requirement \ External Service Tier | `free` | `freemium` | `paid` |
| :--- | :--- | :--- | :--- |
| **`none`** (no key/login) | **`free`** | **`free`** *(unless static paywall)* | **`free`** *(unless static paywall)* |
| **`optional`** (keyless core + optional key) | **`free_with_key`** | **`freemium`** | **`free_with_key`** *(unless static paywall)* |
| **`required`** (key/login/subscription required) | **`free_with_key`** | **`freemium`** | **`paid`** |

### Multi-Dimensional Taxonomy

| Dimension | Cardinality | Allowed Values | Zero-Blank Rule |
| :--- | :--- | :--- | :--- |
| **Execution Mode** (`execution_mode`) | Single | `runnable_script`, `api_or_cli_guide`, `methodology_guide` | Always present |
| **Data Input** (`data_input`) | Single | `built_in_fetcher`, `requires_user_data`, `hybrid`, `none` | Always present |
| **Market** (`markets`) | Multi-label | `CN_A`, `HK`, `US`, `JP`, `EU`, `UK`, `CA`, `GLOBAL`, `OTHER` | `GLOBAL` is mutually exclusive with 1–3 regional hits; `4+` regions collapse to `["GLOBAL"]`; `OTHER` represents concrete single-country/regional markets outside the 7 major regions (never coerced to `GLOBAL`) |
| **Asset Class** (`asset_classes`) | Multi-label | `stock`, `fund_etf`, `reit`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx`, `macro` | Multi-label; Crypto lives strictly here, not in Market |
| **Investment Philosophy** (`investment_philosophy`) | Multi-label | `value`, `growth`, `indexing`, `quantitative`, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, `Neutral` | Extensible single-source taxonomy (`INVESTMENT_PHILOSOPHY_TAXONOMY`); defaults to `["Neutral"]` when empty |
| **Access Tier** (`access_tier`) | Single | `free`, `free_with_key`, `freemium`, `paid` | Locked 4-tier external API/key model (static paywall guard enforces `paid`) |
| **Security & Quality** (`security_status`, `implementation_quality`) | Single each | `clean` \| `suspicious` \| `uninspected`; `code_implementation` \| `doc_code_mismatch` \| `stub_or_mock` \| `no_code` \| `uninspected` | `suspicious` and `stub_or_mock` are hard-excluded from all search |
| **Mutation & Live Trading** (`mutation_scope`, `live_trading`) | Single each | `read_only` \| `local_write` \| `external_mutation` \| `unverified`; `none` \| `paper_or_backtest` \| `live_broker_order` \| `unverified` | Orthogonal capability states (`0` ranking penalty for `live_trading`) |
| **Language** (`language`) | Single | `en`, `zh`, `es`, `fr`, `ja`, `ko`, `other` | Internal/Web UI only; omitted from MCP outputs |

---

## 4. Platform-Agnostic 2-Step Identity & Version Resolution

```mermaid
flowchart TD
  CAND["Incoming Crawled Skill Version"]
  S1A{"1a. Same canonical sourceKey (platform + stable listing ID)?"}
  S1B{"1b. Same cleanPackageSha256 (author files only) or skillMdSha256?"}
  S1C{"1c. Exact normalized upstream/homepage URL match?"}
  S2A["2a. Cross-Platform Recall: shared non-boilerplate file SHA, frontmatter.name, exact homepageUrl, or embedding cosine >= 0.92 + file-tree overlap (cap 3 candidates)"]
  S2B{"2b. gemini-decision-2 Lineage Gate: same_skill_lineage >= 0.92?"}
  MERGE["Attach as Version of Existing Object + Re-elect Primary Version (non-mirror > non-installed-copy > valid semver > lineage hint > author file count > stars*5+downloads > stars > downloads > published_at)"]
  NEW["Create New Canonical Skill Object"]

  CAND --> S1A
  S1A -->|Yes| MERGE
  S1A -->|No| S1B
  S1B -->|Yes| MERGE
  S1B -->|No| S1C
  S1C -->|Yes| MERGE
  S1C -->|No| S2A --> S2B
  S2B -->|Yes| MERGE
  S2B -->|No| NEW
```

* **`cleanPackageSha256`**: Strips platform-injected wrappers (`_meta.json`, `_skillhub_meta.json`, `skill-card.md`, `.DS_Store`, `thumbs.db`, `__MACOSX/`) before hashing, so identical skill packages hosted on GitHub, ClawHub, and SkillHub always collapse to one version hash.
* **Version-Scoped Source Provenance & Integrity Gates**: `src/pipeline/daily-refresh.ts` deduplicates `object_sources` inserts by `(version_id, platform, url)`, collapses SkillHub `clawhub_<handle>` / `<handle>` alias pairs (preferring the `clawhub_`-prefixed canonical URL and merging stats monotonically/chronologically), normalizes unsafe GitHub path characters, preserves existing `is_primary` flags on non-winning version upserts, and runs `repairV3Sources()` + `auditV3Db()` at the end of every refresh so `objects.source_count` stays synchronized with distinct `(platform, url)` listings, duplicate same-repo GitHub entries per version are collapsed to the best installable/pinned path, and primary versions always remain linked to active sources. In native install projection (`skill-card@1` and `packages/cli`), SkillHub URLs are parsed strictly (rejecting nonstandard ports, credentials, query/hash, and dot traversal) and slugs shared by multiple SkillHub publishers across any tracked version downgrade to link-only (`command: null`).
* **No Suspect Merges & `same-skill-md` Slug Guard**: Deterministic `same-skill-md` matching refuses to merge distinct non-generic skill directory slugs with low author file-tree overlap (`authorFilePathJaccard < 0.2`), and cross-platform version linking requires deterministic proof (Step 1) or high-confidence Decision API lineage confirmation (`>= 0.92`, Step 2), eliminating false merges across unrelated skills.

---

## 5. SQLite Data Model (Clean-Slate v4 — see [`data-schema.md`](./data-schema.md))

```mermaid
erDiagram
  objects ||--o{ object_versions : has
  objects ||--o{ object_sources : listed_on
  objects ||--o{ skill_aliases : resolves
  objects ||--|| objects_fts : indexed_in
  object_versions ||--o{ object_version_interfaces : uses
  interfaces ||--o{ object_version_interfaces : referenced_by

  objects {
    TEXT object_id PK
    TEXT name
    TEXT author
    TEXT summary
    TEXT language
    TEXT primary_version_id
    INTEGER downloads
    INTEGER installs
    INTEGER stars
    INTEGER source_count
    INTEGER version_count
    TEXT first_seen
    TEXT last_updated
    BLOB embedding
  }

  object_versions {
    TEXT version_id PK
    TEXT object_id FK
    TEXT skill_id
    TEXT version_label
    TEXT published_at
    INTEGER is_primary
    TEXT skill_md
    TEXT file_tree
    TEXT markets
    TEXT asset_classes
    TEXT investment_philosophy
    TEXT expected_input
    TEXT expected_output
    TEXT capabilities
    TEXT limitations
    TEXT execution_mode
    TEXT data_input
    TEXT security_status
    TEXT implementation_quality
    TEXT mutation_scope
    TEXT live_trading
    TEXT access_tier
    TEXT credentials
    TEXT data_providers
    TEXT outbound_hosts
    TEXT quick_start_hints
  }

  object_sources {
    INTEGER id PK
    TEXT object_id FK
    TEXT version_id
    TEXT platform
    TEXT url
    TEXT author
    INTEGER downloads
    INTEGER stars
    TEXT license
  }

  excluded_fingerprints {
    TEXT fingerprint PK
    TEXT object_id
    TEXT source_url
    TEXT reason
    TEXT excluded_at
  }

  update_reports {
    TEXT run_date PK
    TEXT generated_at
    TEXT report_json
  }

  skill_aliases {
    TEXT skill_id PK
    TEXT object_id FK
    TEXT version_id
  }

  meta {
    TEXT key PK
    TEXT value
  }

  interfaces {
    TEXT interface_id PK
    TEXT name
    TEXT provider
    TEXT kind
    TEXT official_status
    TEXT side_effect_class
    TEXT access_tier
    TEXT auth_type
    TEXT purpose
    TEXT datasets_by_tier
    TEXT scope
    TEXT docs_url
    INTEGER linked_skill_count
    TEXT verification_status
    BLOB embedding
    TEXT embedding_hash
  }

  object_version_interfaces {
    TEXT version_id PK
    TEXT interface_id PK
    TEXT requirement
    TEXT observed_version
  }
```

---

## 6. Skill Lab API, Source Resolution & Remote MCP

Skillplexity separates **discovery & resolution** (server-owned) from **user consent, credentials, and local installation** (client-owned). Both the Skill Lab REST endpoints (`/api/objects/*`) and the Streamable HTTP MCP endpoint (`/mcp`) delegate to the same in-process search handler and `src/server/install.ts` resolver.

```mermaid
sequenceDiagram
  autonumber
  participant User as Investor
  participant Agent as Local Agent (Codex / Claude Code / OpenClaw)
  participant Server as Skillplexity (REST /api/objects/* or MCP /mcp)
  participant DB as SQLite + Opt-Out Check
  participant Upstream as Provider Metadata API (GitHub / ClawHub)

  User->>Agent: "Find a free US 10-K skill with no API key"
  Agent->>Server: search_skills(query) / GET /api/objects/search?q=...&market=US&accessTier=free
  Server->>DB: Shared rate-limit check -> Hybrid or FTS5 search
  Server-->>Agent: Ranked shortlist (objectId, primary versionId, taxonomy)
  alt MCP inspect_skills (0 upstream network calls)
    Agent->>Server: inspect_skills(objectIds, agent)
    Server->>DB: Local canonical lookup + exclusion check
    Server-->>Agent: Real-time 4-section Mini Skill Card Markdown
  else REST /api/objects/:objectId/install (on-demand live verification)
    Agent->>Server: GET /api/objects/:objectId/install?versionId=...&agent=...
    Server->>DB: Strict canonical (objectId, versionId) lookup + exclusion check + version-scoped object_sources
    alt Positive 5m in-memory cache miss & eligible GitHub/ClawHub target
      Server->>Upstream: Fixed-origin HTTPS metadata check (no redirects, <= 2 probes, 3s deadline)
      Upstream-->>Server: Commit/path or owner/slug/version verification
    end
    Server-->>Agent: verified (argv[]), link_only (sourceUrl), or unavailable + Cache-Control: no-store
  end
  Agent->>User: Show publisher, sourceUrl, version, access requirements, target & ask consent
  alt User approves & local CLI available
    Agent->>Upstream: Run validated argv without shell (upstream provider supplies files)
    Agent-->>User: Confirm installed identity & location
  else User declines or chat-only client
    Agent-->>User: Stop or hand off reviewed sourceUrl / command
  end
```

### Security, Quota, and Transport Boundaries

| Control | Implementation | Notes |
| --- | --- | --- |
| **Companion file isolation** | `src/server/api.ts` serves the primary entry document (`entry_path` / `SKILL.md`) directly from SQLite without touching storage, and guards non-primary `/skills/:id/file` paths before any storage read or ZIP extraction. | Non-primary companion files return `403` publicly unless `ENABLE_FILE_INSPECTION=true`. `/health` exposes `fileInspectionEnabled` so `web/app.js` renders companion tree rows read-only when disabled. |
| **Web security headers & anti-scraping quotas** | `src/server/api.ts` sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, and SPA `Content-Security-Policy`; bounds search page depth (`<= 10`), query length (`<= 300`), and per-request Decision calls (`<= 3`); coalesces concurrent searches; caches `/browse/facets`; and applies per-client read quotas plus a global Gemini search budget guard with automatic FTS5 fallback. | Prevents deep-page Gemini cost amplification and unthrottled scraping while preserving responsive degraded search. |
| **Canonical resolution & takedown checks** | `src/server/install.ts` queries `objects` + `object_versions` directly without legacy fallbacks, queries `object_sources` strictly by `(object_id, version_id)`, and rechecks `excluded_fingerprints` + `data/opt-out-sources.json` before serving cached evidence. | Distinguishes `unknown_object` vs `unknown_version` (`404`). Never substitutes another version or falls back across versions. |
| **SSRF-safe provider verification** | Fixed HTTPS origins (`api.github.com`, `clawhub.ai`), `redirect: "manual"`, 64 KB response cap, max 2 probes per request, 3 s deadline, strict argument validation (no `-` option injection, traversal, globs, or credentials). Only triggered on REST `/install`; MCP `inspect_skills` performs zero upstream HTTP calls. | Bounded 5-minute positive-only in-memory cache (512 entries, never persisted to read-only SQLite); probe timeouts/429/5xx downgrade to `check_failed` without marking permanent removal. |
| **Shared ingress & probe quotas** | `src/server/rate-limit.ts` applies a shared `120/min` ingress bucket across search-mode `/objects/search`, `/api/objects/search`, `/mcp`, and `/[api/]objects/:objectId/install`, a separate `30/min` provider-probe bucket, and a `240/min` catalog-read bucket (`429` + `Retry-After`). | In-process per container instance; complement with reverse-proxy or edge rate rules on `/api/*` and `/mcp`. |
| **MCP transport & HTTP bridge** | `src/server/mcp.ts` uses `@modelcontextprotocol/sdk` Streamable HTTP in stateless JSON mode; `src/server/api.ts` excludes `/mcp` from wildcard `cors()` and enforces Origin allowlists + `Mcp-Session-Id` exposure; `src/server/index.ts` forwards `x-forwarded-proto`, multi-value headers, and client disconnect `AbortSignal`. | All three tools — `search_skills` (compact triage JSON omitting routine `installReadiness` & `liveTrading: "unverified"`), `inspect_skills` (de-noised 4-section Mini Skill Card Markdown projected live from canonical v4 columns), and `search_interfaces` (lean verified financial data-interface discovery powered by hybrid deterministic rules + `gemini-embedding-2` semantic search with automatic lexical fallback, optional `accessTier` filter, and `topSkills` handoff) — return single-channel `content[0].text` only (no `structuredContent` duplication) and strip file manifests, `zip_key`, internal scanner evidence, and raw `SKILL.md`. |
