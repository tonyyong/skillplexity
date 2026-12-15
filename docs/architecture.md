# Skillplexity Architecture

Skillplexity v1.0 is a lightweight, high-precision indexing, classification, and hybrid search platform for investment-domain AI agent skills. It runs on **Node.js 24+** built-in `node:sqlite` + native `fetch`, with only three runtime npm dependencies (`hono`, `fflate`, `tsx`).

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
    DECIDE["Gemini Decisions API (gemini-decision-1, v3.5)"]
    EMBED["Gemini Embedding 2 (768d Int8)"]
    SUM["Gemini 3.5 Flash Lite (Summary & Tags)"]
  end

  subgraph Storage["Unified Storage"]
    DB[("skills-v3.db (Single SQLite + FTS5 + Int8 Vectors)")]
    OBJ[("Optional Object Storage (Self-Hosted Only)")]
  end

  subgraph Runtime["Stateless HTTP Server (Cloud Run / Docker)"]
    API["Hono API Server (< 600ms Cold Start, ~80 MB RAM)"]
    SEARCH["2-Stage Hybrid Search Engine (FTS5 + Cosine + Lazy Gate)"]
    SPA["Vanilla Web SPA (Skill Library, Detail, Daily Reports)"]
  end

  subgraph Consumers["Clients & Downstream Services"]
    WEB["skillplexity.com (Public Users)"]
    EVAL["Downstream Consumers (Compatible HTTP Endpoints)"]
  end

  Sources --> CRAWL --> STAGING --> RESOLVE
  RESOLVE --> DECIDE
  RESOLVE --> EMBED
  RESOLVE --> SUM
  DECIDE --> DB
  EMBED --> DB
  SUM --> DB
  RESOLVE -.->|"Optional self-hosted sync"| OBJ

  DB --> API
  OBJ -.->|"Optional self-hosted file read"| API
  API --> SEARCH
  API --> SPA
  WEB --> SPA
  EVAL --> API
```

### Design Principles

* **Single-SQLite Source of Truth**: Replaces fragmented JSON dumps and multi-hundred-megabyte search caches with one normalized SQLite database (`skills-v3.db`) storing objects, multi-dimensional facets, version metadata, sources, FTS5 full-text index, Int8-quantized 768d embeddings, opt-out fingerprints, and daily update reports.
* **Fast Local Queries**: Homepage browse, facet filtering, and search execute purely in SQLite (`< 5 ms` browse). Self-hosted deployments can optionally connect an object-storage bucket if they require on-demand file inspection.
* **Three Gemini APIs, Zero Legacy SDKs**: Uses `gemini-decision-1` (`v1beta/decisions`, zero output tokens) for structured classification, version lineage gating, and search precision verification; `gemini-embedding-2` (`v1beta`) for 768d bilingual semantic recall; and `gemini-3.5-flash-lite` (`v1/interactions`) only for newly admitted skills lacking an `aiSummary`.

---

## 2. Two-Stage Hybrid Search & Lazy Long-Tail Pagination

```mermaid
sequenceDiagram
  autonumber
  participant U as Browser / API Client
  participant S as Hono API (/objects/search)
  participant SQL as SQLite (FTS5 + Int8 Cosine)
  participant LRU as Session Pool Cache (5 min TTL)
  participant G as Gemini Decisions API

  U->>S: GET /objects/search?q=...&market=...&accessPricing=...&page=1
  alt Empty query (Browse Mode)
    S->>SQL: Indexed SQL query + Facet EXISTS + Sort
    SQL-->>S: Exact total + Page rows (< 5 ms)
    S-->>U: 200 JSON (mode: browse)
  else Keyword / Semantic Query (Hybrid Mode)
    S->>LRU: Lookup normalized (query + filters) session
    alt Cache miss (Stage 1 Recall, < 5 ms local + 1 embed call)
      S->>SQL: SQLite FTS5 BM25 (CJK bigrams + ASCII identifiers)
      S->>SQL: 768d Int8 cosine similarity (floor >= 0.42)
      S->>SQL: Apply structured filters (Category, Market, Asset, Philosophy, Access Model, Language, UpdatedWithin)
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
* **Offline Fallback**: If `GEMINI_API_KEY` is unset or temporarily unavailable, `/objects/search` automatically degrades to filtered SQLite FTS5 BM25 ranking.

---

## 3. Single-Pass Classification & 4-Tier Access Model (v3.5)

Every candidate skill is audited in **one** prefill call to `gemini-decision-1` (zero output tokens) over `<skill_package>` evidence (`name`, `summary`, `tags`, package file list, deterministic missing-file audit, detected env-var names, and `SKILL.md` up to 12,000 chars).

```mermaid
flowchart TD
  IN["Skill Evidence Input (SKILL.md + File Tree + Missing-File Check + Env Vars)"]
  DEC["Single-Pass gemini-decision-1 Call (v3.5)"]
  GATE{"Admission Gate: is_investment >= 0.50 AND is_substantive >= 0.45"}
  PURGE["Purge & Record in excluded_fingerprints"]
  DIM["Extract Core Dimensions"]
  PRICE["combineAccessPricing: Masked Bayesian Joint Argmax"]
  FALLBACK["Zero-Blank Guarantees: Markets -> GLOBAL fallback, Philosophy -> Neutral"]
  STORE["UPSERT into objects + object_facets + objects_fts"]

  IN --> DEC --> GATE
  GATE -->|No| PURGE
  GATE -->|Yes| DIM --> PRICE --> FALLBACK --> STORE
```

### Unified 4-Tier Access Model Matrix (`requires_credentials` × `pricing_model`)

Instead of independent access-gate fields that can contradict each other, Skillplexity scores two orthogonal atomic questions (`requires_credentials ∈ {none, optional, required}` and `pricing_model ∈ {free, freemium, paid}`) and computes the maximum joint probability over the 6 legally valid cells (masking out the 3 impossible cells) to classify each skill's external API / subscription requirement:

| `requires_credentials` \ `pricing_model` | `free` | `freemium` | `paid` |
| :--- | :--- | :--- | :--- |
| **`none`** (no key/login) | **`free`** (`auth_tier=no`) | *(masked — illegal)* | *(masked — illegal)* |
| **`optional`** (keyless core + optional key) | **`free_with_key`** (`auth_tier=optional`) | **`freemium`** (`auth_tier=optional`) | *(masked — illegal)* |
| **`required`** (key/login/payment required) | **`free_with_key`** (`auth_tier=yes`) | **`freemium`** (`auth_tier=yes`) | **`paid`** (`auth_tier=yes`) |

### Multi-Dimensional Taxonomy

| Dimension | Cardinality | Allowed Values | Zero-Blank Rule |
| :--- | :--- | :--- | :--- |
| **Skill Category** (`content_type`) | Single | `tool`, `knowledge` (UI: Methodology), `hybrid` | Always present |
| **Market** (`market`) | Multi-label | `CN_A`, `HK`, `US`, `CA`, `GLOBAL` | Regional hits (`>= 0.65`) drop `GLOBAL`; if none `>= 0.65`, falls back to strongest regional `>= 0.40` when stronger than `GLOBAL`, else `GLOBAL` |
| **Asset Class** (`asset_class`) | Multi-label | `stock`, `fund_etf`, `bond`, `option`, `futures`, `commodity`, `crypto`, `fx` | Multi-label (`>= 0.65`); Crypto lives strictly here, not in Market |
| **Investment Philosophy** (`family`) | Multi-label | `value`, `growth`, `indexing`, `arbitrage`, `market-timing`, `charting`, `information`, `alternatives`, `Neutral` | Always populated; defaults to `Neutral` when no specific philosophy `>= 0.65` |
| **Access Model** (`access_pricing`) | Single | `free`, `free_with_key`, `freemium`, `paid` | Derived by masked joint argmax; indicates credential/subscription constraints and syncs `auth_tier` (`no`/`optional`/`yes`) |
| **Language** (`language`) | Single | `en`, `zh`, `es`, `fr`, `ja`, `ko`, `other` | Any non-English human prose selects that language; `en` only for purely English text |

---

## 4. Platform-Agnostic 2-Step Identity & Version Resolution

```mermaid
flowchart TD
  CAND["Incoming Crawled Skill Version"]
  S1A{"1a. Same canonical sourceKey (platform + stable listing ID)?"}
  S1B{"1b. Same cleanPackageSha256 (author files only) or skillMdSha256?"}
  S1C{"1c. Exact normalized upstream/homepage URL match?"}
  S2A["2a. Cross-Platform Recall: shared non-boilerplate file SHA, frontmatter.name, or embedding cosine >= 0.92 + file-tree overlap"]
  S2B{"2b. gemini-decision-1 Lineage Gate: same_skill_lineage >= 0.92?"}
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
