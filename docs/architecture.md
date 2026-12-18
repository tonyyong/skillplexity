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

  subgraph Pipeline["Daily Incremental Pipeline (macOS launchd / CLI)"]
    CRAWL["6 Crawlers + Metadata Refresh + Package Backfill + Access Scanner (9 Stages)"]
    STAGING[("crawl-staging.db (Local Staging)")]
    RESOLVE["2-Step Cross-Platform Identity & Version Resolver"]
    DECIDE["Gemini Decisions API (gemini-decision-2, v3.5)"]
    EMBED["Gemini Embedding 2 (768d Int8)"]
    SUM["Gemini 3.5 Flash Lite (skill-card@1 Semantics, Summary & Tags)"]
  end

  subgraph Storage["Unified Storage"]
    DB[("skills-v3.db (Single SQLite + FTS5 + Int8 Vectors)")]
    OBJ[("Optional Object Storage (Private Self-Hosted Only)")]
  end

  subgraph Runtime["Stateless HTTP Server (Cloud Run / Docker)"]
    BRIDGE["Node HTTP Bridge (AbortSignal + x-forwarded-proto + Body Cap)"]
    LIMIT["Shared Ingress & Provider-Probe Rate Limiter"]
    API["Hono API (/api/objects/*, /objects/*, /browse, /skills/*)"]
    INSTALL["Install Resolver (Canonical Lookup + Fixed-Origin Probes + 5m Cache)"]
    MCP["Streamable HTTP MCP Server (/mcp: search_skills, inspect_skills)"]
    SEARCH["2-Stage Hybrid Search Engine (FTS5 + Cosine + Lazy Gate)"]
    SPA["Vanilla Bilingual Web SPA (EN/ZH, Native Upstream CLI)"]
  end

  subgraph Consumers["Clients & Downstream Services"]
    WEB["skillplexity.com (Browser Users)"]
    AGENTS["AI Coding Agents & CLI (Codex, Claude Code, OpenClaw via MCP / REST / CLI)"]
    EVAL["Downstream skill-eval (Compat Endpoints)"]
  end

  Sources --> CRAWL --> STAGING --> RESOLVE
  RESOLVE --> DECIDE
  RESOLVE --> EMBED
  RESOLVE --> SUM
  DECIDE --> DB
  EMBED --> DB
  SUM --> DB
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
  MCP --> INSTALL
  INSTALL -.->|"Fixed-origin metadata checks (GitHub / ClawHub)"| Sources
  WEB --> BRIDGE
  AGENTS --> BRIDGE
  EVAL --> BRIDGE
```

### Design Principles

* **Single Canonical Apex Origin**: Serves the web UI, Skill Lab REST API (`/api/objects/*`), compatibility endpoints (`/objects/*`, `/browse`, `/skills/*`), and remote MCP (`/mcp`) from `https://skillplexity.com` (with `www.skillplexity.com` returning a `308` permanent redirect preserving query strings).
* **Single-SQLite Source of Truth**: One normalized SQLite database (`skills-v3.db`) stores objects, multi-dimensional facets, version metadata, version-scoped sources, FTS5 full-text index, Int8-quantized 768d embeddings, opt-out fingerprints, and daily update reports.
* **Primary-Doc Preview & Storage Isolation**: Public deployments serve only the primary skill document (`object_versions.skill_md` / `entry_path`) and read-only package directory inventory (`file_tree_json`) directly from SQLite — never streaming or unzipping third-party companion files from storage unless `ENABLE_FILE_INSPECTION=true` is explicitly configured. Non-primary `/skills/:id/file` paths fail closed (`403`) before any object-storage read or ZIP extraction.
* **Three Gemini APIs, Zero Legacy AI SDKs**: Uses `gemini-decision-2` (`v1beta/decisions`, zero output tokens) for structured classification, version lineage gating, and search precision verification; `gemini-embedding-2` (`v1beta`) for 768d bilingual semantic recall; and `gemini-3.5-flash-lite` (`v1/interactions`) only for newly admitted skills lacking an `aiSummary`.
* **Zero-DB Structured Access Telemetry & Issue Reporting**: `src/server/telemetry.ts` emits single-line Cloud Logging JSON events (`logType: "skillplexity_event"`) across Web SPA (`POST /api/events` + `X-Skillplexity-Channel: web`), CLI (`skillplexity-cli`), REST API, and Remote MCP (`/mcp`) without writing to the read-only SQLite image or storing raw IP/PII. Skill detail pages include a structured bilingual "Report issue" panel that records the report category and opens a pre-filled GitHub Issue form.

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
    S->>SQL: Indexed SQL query + Facet EXISTS + Sort
    SQL-->>S: Exact total + Page rows (< 5 ms)
    S-->>U: 200 JSON (mode: browse)
  else Keyword / Semantic Query (Hybrid Mode)
    S->>LRU: Lookup normalized (query + filters) session
    alt Cache miss (Stage 1 Recall, < 5 ms local + 1 embed call)
      S->>SQL: SQLite FTS5 BM25 (CJK bigrams + ASCII identifiers)
      S->>SQL: 768d Int8 cosine similarity (floor >= 0.42)
      S->>SQL: Apply structured filters (Category, Market, Asset, Philosophy, Access Tier, Language, UpdatedWithin)
      S->>LRU: Reciprocal Rank Fusion (RRF, k=60) -> ordered pool P (up to 500)
    end
    loop Until enough verified hits for requested page or pool exhausted
      S->>G: Stage 2 Verify next 36-candidate window (single prefill call, 0 output tokens)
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

* **No Unstructured Code Noise**: Only structured fields (`name`, `summary`, `tags`, `env_vars`) and `SKILL.md` are indexed — raw Python/JS helper files are never dumped into the search index.
* **Bilingual FTS5 Tokenization**: `tokenizeForFts` keeps technical ASCII identifiers (`TUSHARE_TOKEN`, `akshare`, `TdxExHq_API`) intact while splitting contiguous CJK runs into overlapping bigrams for accurate Chinese phrase recall with zero native SQLite extensions.
* **Progressive Lazy Verification**: Page 1 verifies only the top window (36 candidates) from the 500-item RRF pool. Pages 2, 3, and beyond verify subsequent windows on demand, preventing common keywords from flooding Page 3+ with irrelevant skills while supporting deep pagination.
* **Offline Fallback**: If `GEMINI_API_KEY` is unset or temporarily unavailable, search automatically degrades to filtered SQLite FTS5 BM25 ranking.

---

## 3. Single-Pass Classification & 4-Tier Access Model (v3.5)

Every candidate skill is audited in **one** prefill call to `gemini-decision-2` (zero output tokens) over `<skill_package>` evidence (`name`, `summary`, `tags`, package file list, deterministic missing-file audit, detected env-var names, and `SKILL.md` up to 12,000 chars).

```mermaid
flowchart TD
  IN["Skill Evidence Input (SKILL.md + File Tree + Missing-File Check + Env Vars)"]
  DEC["Single-Pass gemini-decision-2 Call (v3.5)"]
  GATE{"Admission Gate: is_investment >= 0.50 AND is_substantive >= 0.40"}
  PURGE["Purge & Record in excluded_fingerprints"]
  DIM["Extract Core Dimensions"]
  TIER["Masked Bayesian Joint Argmax -> 4-Tier accessTier"]
  FALLBACK["Zero-Blank Guarantees: Markets -> GLOBAL fallback, Philosophy -> Neutral"]
  STORE["UPSERT into objects + object_facets + objects_fts"]

  IN --> DEC --> GATE
  GATE -->|No| PURGE
  GATE -->|Yes| DIM --> TIER --> FALLBACK --> STORE
```

### Unified 4-Tier External Access Tier Matrix (Credentials × Third-Party Service Tier)

Skillplexity itself is completely free; `accessTier` describes only what **external third-party API keys, accounts, or paid data plans** a skill relies on. Instead of independent access-gate fields that can contradict each other, Skillplexity scores two orthogonal atomic questions (credential requirement `∈ {none, optional, required}` and external service tier `∈ {free, freemium, paid}`) and computes the maximum joint probability over the 6 legally valid cells (masking out the 3 impossible cells):

| Credential Requirement \ External Service Tier | `free` | `freemium` | `paid` |
| :--- | :--- | :--- | :--- |
| **`none`** (no key/login) | **`free`** (`auth_tier=no`) | *(masked — illegal)* | *(masked — illegal)* |
| **`optional`** (keyless core + optional key) | **`free_with_key`** (`auth_tier=optional`) | **`freemium`** (`auth_tier=optional`) | *(masked — illegal)* |
| **`required`** (key/login/subscription required) | **`free_with_key`** (`auth_tier=yes`) | **`freemium`** (`auth_tier=yes`) | **`paid`** (`auth_tier=yes`) |

### Multi-Dimensional Taxonomy

| Dimension | Cardinality | Allowed Values | Zero-Blank Rule |
| :--- | :--- | :--- | :--- |
| **Skill Category** (`content_type`) | Single | `tool`, `knowledge` (UI: Methodology), `hybrid` | Always present |
| **Market** (`market`) | Multi-label | `CN_A`, `HK`, `US`, `CA`, `GLOBAL` | Regional hits (`>= 0.65`) drop `GLOBAL`; if none `>= 0.65`, falls back to strongest regional `>= 0.40` when stronger than `GLOBAL`, else `GLOBAL` |
| **Asset Class** (`asset_class`) | Multi-label | `stock`, `fund_etf`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx` | Multi-label (`>= 0.65`); Crypto lives strictly here, not in Market |
| **Investment Philosophy** (`family`) | Multi-label | `value`, `growth`, `indexing`, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, `Neutral` | Always populated; defaults to `Neutral` when no specific philosophy `>= 0.55` |
| **Access Tier** (`accessTier`) | Single | `free`, `free_with_key`, `freemium`, `paid` | Derived by masked joint argmax; indicates external third-party API key / plan requirements (persisted in SQLite `objects.access_pricing` and synced to `auth_tier`) |
| **Language** (`language`) | Single | `en`, `zh`, `es`, `fr`, `ja`, `ko`, `other` | Any non-English human prose selects that language; `reconcileSkillLanguage()` reconciles CJK names/summaries so mixed-language skills are never misclassified as `en` |

---

## 4. Platform-Agnostic 2-Step Identity & Version Resolution

```mermaid
flowchart TD
  CAND["Incoming Crawled Skill Version"]
  S1A{"1a. Same canonical sourceKey (platform + stable listing ID)?"}
  S1B{"1b. Same cleanPackageSha256 (author files only) or skillMdSha256?"}
  S1C{"1c. Exact normalized upstream/homepage URL match?"}
  S2A["2a. Cross-Platform Recall: shared non-boilerplate file SHA, frontmatter.name, or embedding cosine >= 0.92 + file-tree overlap"]
  S2B{"2b. gemini-decision-2 Lineage Gate: same_skill_lineage >= 0.92?"}
  MERGE["Attach as Version of Existing Object + Re-elect Primary Version (semver > lineage hint > file count > downloads > published_at)"]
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

* **`cleanPackageSha256`**: Strips platform-injected wrappers (`_meta.json`, `_skillhub_meta.json`, `skill-card.md`, `.DS_Store`, `__MACOSX/`) before hashing, so identical skill packages hosted on GitHub, ClawHub, and SkillHub always collapse to one version hash.
* **Version-Scoped Source Provenance & Integrity Gates**: `src/pipeline/daily-refresh.ts` deduplicates `object_sources` inserts by `(version_id, platform, url)`, normalizes unsafe GitHub path characters, preserves existing `is_primary` flags on non-winning version upserts, and runs `repairV3Sources()` + `auditV3Db()` at the end of every refresh so `objects.source_count` stays synchronized with distinct `(platform, url)` listings, duplicate same-repo GitHub entries per version are collapsed to the best installable/pinned path, and primary versions always remain linked to active sources.
* **No Suspect Merges**: Cross-platform version linking requires deterministic proof (Step 1) or high-confidence Decision API lineage confirmation (`>= 0.92`, Step 2), eliminating false merges across unrelated skills.

---

## 5. SQLite Data Model (`skills-v3.db`)

```mermaid
erDiagram
  objects ||--o{ object_versions : has
  objects ||--o{ object_facets : tagged_with
  objects ||--o{ object_sources : listed_on
  objects ||--|| objects_fts : indexed_in
  objects ||--o{ legacy_id_map : aliases

  objects {
    TEXT object_id PK
    TEXT name
    TEXT author
    TEXT summary
    TEXT primary_version_id
    TEXT content_type
    TEXT auth_tier
    TEXT access_pricing
    TEXT language
    REAL quality_score
    INTEGER downloads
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
    TEXT file_tree_json
    TEXT clean_package_sha256
    TEXT skill_md_sha256
    TEXT access_profile_json
    TEXT static_facts_json
    TEXT llm_semantics_json
    TEXT skill_card_json
  }

  object_facets {
    TEXT object_id FK
    TEXT facet_type
    TEXT value
    REAL confidence
  }

  object_sources {
    INTEGER id PK
    TEXT object_id FK
    TEXT version_id
    TEXT platform
    TEXT url
    TEXT author
    INTEGER downloads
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
  Agent->>Server: search_skills / GET /api/objects/search?q=...&market=US&accessTier=free&authTier=no
  Server->>DB: Shared rate-limit check -> Hybrid or FTS5 search
  Server-->>Agent: Ranked shortlist (objectId, primary versionId, taxonomy)
  Agent->>Server: inspect_skills / GET /api/objects/:objectId/install?versionId=...&agent=...
  Server->>DB: Strict canonical (objectId, versionId) lookup + exclusion check + version-scoped object_sources
  alt Positive 5m cache miss & eligible GitHub/ClawHub target
    Server->>Upstream: Fixed-origin HTTPS metadata check (no redirects, <= 2 probes, 3s deadline)
    Upstream-->>Server: Commit/path or owner/slug/version verification
  end
  Server-->>Agent: verified (argv[]), link_only (sourceUrl), or unavailable + Cache-Control: no-store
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
| **SSRF-safe provider verification** | Fixed HTTPS origins (`api.github.com`, `clawhub.ai`), `redirect: "manual"`, 64 KB response cap, max 2 probes per request, 3 s deadline, strict argument validation (no `-` option injection, traversal, globs, or credentials). | Bounded 5-minute positive-only in-memory cache (512 entries); probe timeouts/429/5xx downgrade to `check_failed` without marking permanent removal. |
| **Shared ingress & probe quotas** | `src/server/rate-limit.ts` applies a shared sliding-window bucket across `/objects/search`, `/api/objects/search`, and `/mcp` plus a separate provider-probe bucket (`429` + `Retry-After`). | In-process per Cloud Run instance; complement with Cloudflare edge rate rules on `/api/*` and `/mcp`. |
| **MCP transport & HTTP bridge** | `src/server/mcp.ts` uses `@modelcontextprotocol/sdk` Streamable HTTP in stateless JSON mode; `src/server/api.ts` excludes `/mcp` from wildcard `cors()` and enforces Origin allowlists + `Mcp-Session-Id` exposure; `src/server/index.ts` forwards `x-forwarded-proto`, multi-value headers, and client disconnect `AbortSignal`. | `inspect_skills` loads `object_versions.skill_card_json` (falling back to static-only `skill-card@1`), derives `versionScan.dependencies` from zip-backed `card.runtime.packages` or `access_profile_json` (`null` when unscanned), exposes `catalogStats` (author, downloads, installs, version/source counts, freshness timestamps), renders a templated Mini Skill Card Markdown in `content[0].text`, and strips file manifests, `zip_key`, internal scanner evidence, and raw `SKILL.md`. |
