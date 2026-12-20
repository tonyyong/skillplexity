# AI Models, Static Scanner & Input/Output Specification

Single source of truth for every static scanner stage and every AI/model call site across Skillplexity's **offline ingestion pipeline** and **online search engine** — including exact inputs, truncation/distillation budgets, model & effort defaults, outputs, MECE field boundaries, and code locations.

> **Synchronization Rule**: Whenever any prompt, static scanner scope, `distillSkillMd` budget, Decision API rubric/threshold, embedding format, or schema column changes, update this file alongside [`data-schema.md`](./data-schema.md) in the same PR.

---

## 1. End-to-End Panorama (1 Static Scanner + 5 AI Call Sites + 0-LLM Online Projection)

```mermaid
flowchart TD
  subgraph Offline["Offline Ingestion (Once per New or Updated Skill Version)"]
    ZIP["Full Skill Package ZIP + SKILL.md"]
    S0["Stage 0: Local Static Scanner\n(0 API calls, Full-ZIP scan)"]
    M1["AI Call 1: Classification & Security Gate\ngemini-decision-2 (v1beta/decisions, 0 output tokens)"]
    M2["AI Call 2: Generative Metadata & Startup IO\ngemini-3.5-flash-lite default (v1/interactions, low/default effort)"]
    M3["AI Call 3: Document Embedding\ngemini-embedding-2 (768d -> 772-byte Int8 BLOB)"]
    DB[("SQLite Clean-Slate v4\nobjects + object_versions + object_sources + objects_fts")]

    ZIP --> S0
    S0 --> M1
    S0 --> M2
    M1 -->|"Locked MECE labels + securityStatus"| M2
    M1 --> DB
    M2 -->|"Grounded prose, IO, credentials, hints"| DB
    S0 --> M3
    M1 --> M3
    M2 --> M3
    M3 --> DB
  end

  subgraph Online["Online Search & Inspect (Real-Time per Query)"]
    Q["User / Agent Query"]
    M4["AI Call 4: Query Embedding + Stage 1 Recall\ngemini-embedding-2 (cached 5m) + Local Int8 Cosine + Entity Boost"]
    M5["AI Call 5: Stage 2 Precision Rerank & Abstention\ngemini-decision-2 (36 candidates / 1 prefill call, 0 output tokens)"]
    PROJ["Online Card Projection (0 AI calls, <0.1 ms/card)\nsearch_skills JSON + inspect_skills Markdown + Web UI"]

    Q --> M4 --> M5 --> PROJ
    DB --> M4
    DB --> M5
    DB --> PROJ
  end
```

### Master Inventory of All Components

| # | Stage | Phase | Model / Engine & Effort | Endpoint | Code Location | Input Summary | Output Written / Returned |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **0** | **Full-ZIP Static Scanner** | Offline | Local TypeScript (`0` API calls) | — | `src/core/skill-card.ts` (`extractStaticFacts`) | Entire skill ZIP (`<=512 KB/file`, `<=100 MB` total) + `SKILL.md` | Deterministic facts, dependencies, domains, `envEvidence` + `envSnippets`, `securitySignals` + `securitySnippets`, full-script CLI/output clues |
| **1** | **Classification & Security Gate** *(+ rare Lineage check)* | Offline | `gemini-decision-2` (prefill, `0` output tokens) | `v1beta/decisions` | `src/pipeline/process-v4.ts` (`buildV4DecisionEvidence`, `buildV4DecisionQuestions`) & `src/core/version-resolver.ts` | Static evidence + `SKILL.md` + script excerpts | Admission (`is_investment`, `is_substantive`), `execution_mode`, `data_input`, `access_tier`, `mutation_scope`, `live_trading`, `security_status`, `implementation_quality`, `language`, `markets`, `asset_classes`, `investment_philosophy` |
| **2** | **Generative Metadata & Startup IO** | Offline | `gemini-3.5-flash-lite` (API default / low effort; pluggable) | `v1/interactions` (`store: false`) | `src/pipeline/process-v4.ts` (`buildV4TextPrompt`, `callGeminiFlashLite`) | Static evidence + Decision-locked labels + `SKILL.md` + script code | 10 JSON fields: `summary`, `expectedInput`, `sampleInput`, `expectedOutput`, `capabilities`, `limitations`, `docCodeDriftNote`, `securityNote`, `credentials[]`, `quickStartHints[]` |
| **3** | **Document Embedding** | Offline | `gemini-embedding-2` (768d) | `v1beta:embedContent` | `src/core/schema-v4.ts` (`buildV4EmbeddingDocument`, `distillSkillMd`) | Deduplicated structured header + `distillSkillMd(skill_md, 5000)` *(no raw code, no negative fields)* | `objects.embedding` (`772`-byte Int8 BLOB: 4-byte Float32 scale + 768 Int8 dims) |
| **4** | **Query Embedding & Stage 1 Recall** | Online | `gemini-embedding-2` (768d, 5m LRU cache) | `v1beta:embedContent` | `src/core/search-engine.ts` (`getQueryEmbedding`, `buildPool`) | `task: search result \| query: <query>` | Top-500 candidate pool ranked by Int8 cosine (`>=0.42`) + reverse entity boost (`+0.06`), excluding `suspicious` & `stub_or_mock` |
| **5** | **Stage 2 Precision Rerank & Abstention** | Online | `gemini-decision-2` (prefill, `0` output tokens) | `v1beta/decisions` | `src/core/search-engine.ts` (`verifyWindow`, `formatVerifyCandidateLine`) | Query + 36 compact candidate lines (each with `distillSkillMd(skill_md, 300)`) | Calibrated `likelihood` (`0..1`), threshold `>=0.68`, quality demotion (`doc_code_mismatch -0.10`, `uninspected -0.03`), abstention + `nearMatches` |
| **—** | **Skill Card Rendering (`inspect_skills` / Web)** | Online | Pure TypeScript (`0` AI calls, `<0.1 ms/card`) | — | `src/core/schema-v4.ts` (`projectSkillCardFromV4`) & `src/core/skill-card.ts` (`renderMiniSkillCardMarkdown`) | Canonical SQLite columns (`objects`, `object_versions`, `object_sources`) | `skill-card@1` JSON + single-channel 4-section Mini Skill Card Markdown |

---

## 2. Stage 0 — Local Full-ZIP Static Scanner (`0` API Calls)

**Code**: `src/core/skill-card.ts` (`readPackageTextEntriesFromZip`, `extractStaticFacts`, `detectStaticSecurityEvidence`, `extractStaticIoClues`).

### Decompression & Fail-Closed Scope
* Extracts **all files** scoped to the skill's `root_dir` from its local ZIP archive.
* Safety caps against zip bombs: **`512 KB` per file**, **`100 MB` total decompressed** (`MAX_TOTAL_DECOMPRESSED`).
* If any business script exceeds these bounds (`text === null`) or the ZIP is missing locally (`packageSource === "db_metadata_only"`), the scanner emits `oversized_or_unextracted_scripts` and forces `security_status = "uninspected"` and `implementation_quality = "uninspected"` (fail-closed — never silently marked `clean`).

### Full-Package Deterministic Checks (No File Sampling or Tail Truncation)
| Check Category | Exact Scope Scanned | Key Outputs |
| :--- | :--- | :--- |
| **Code & Boilerplate Accounting** | All script files (`.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`, `.sh`, `.bash`, `.rb`, `.go`, `.r`) | `scriptsCount` (excludes non-logic boilerplate `handler.py` and pure `pip`/`npm` `install.sh` from business count while preserving dependency parsing), `knownScriptPaths`, `engines` (`script_runtimes`) |
| **Dependencies & OS Blockers** | All manifests (`requirements*.txt`, `pyproject.toml`, `package.json`, `Pipfile`, `clawhub.json`, `skill.json`), all scripts, and `SKILL.md` bash blocks | `hasManifest`, `pip`, `npm`, `osBlockers` (`systemRequirements`, e.g. `weasyprint`, `playwright`, `ta-lib`, `MetaTrader5`), `externalDependencies` (`mcps`, `skills`, `cliTools`) |
| **Outbound Hosts & Data Providers** | Every text/code file in the ZIP (`for (const f of files)`) | `codeDomains` (`outbound_hosts`), `gatedCodeDomains`, `dataProviders` |
| **Credentials & Config Env Vars** | Every text/code file in the ZIP (`for (const f of files)`) | `envEvidence` (`envVar`, `inCode`, `hardFail`), `envSnippets` (up to 2 real context lines per var), `configEnvVars` (non-secret URLs/ports/paths separated from secrets) |
| **Safety & Mutation Evidence** | Every script file (`for (const f of files)`) + doc signals | `localWriteEvidence`, `brokerOrderEvidence`, `hasExternalMutations`, `hasPaywallGate`, `staticWarnings` (`references_hardcoded_local_path`, `self_installs_packages_at_runtime`, `no_manifest_with_third_party_imports`, `pinned_hash_requirements_risk`) |
| **Full-Package Security Signals** | **`SKILL.md` + ALL companion `.md`/`.txt`/`.rst`/`.prompt` docs + ALL script files** (including `install.sh`, `handler.py`, and `tests/`) | `securitySignals` (`prompt_injection_pattern`, `remote_self_update_overwrite`, `sensitive_host_credential_path`, `bulk_env_exfiltration_pattern`, `obfuscated_code_execution`, `untrusted_curl_pipe_shell` with strict per-downloader `curl`/`wget` flag & hostname allowlists) + `securitySnippets` (up to 6 exact offending `file [signal]: line` snippets) |
| **Full-Script CLI / IO Clues** | **ALL business scripts** (`argparse`, `click`, `typer`, `sys.argv`, `process.argv`, `.to_csv`, `.to_excel`, `.savefig`, `json.dumps`, PDF libraries) + `SKILL.md` fenced CLI usage blocks | `cliInputClues` (up to 14 lines), `outputClues` (`CSV file`, `Excel workbook`, `Chart/image output`, `JSON output`, `PDF report`) |

---

## 3. Offline AI Call 1 — Classification & Security Gate (`gemini-decision-2`)

**Code**: `src/pipeline/process-v4.ts` (`buildV4DecisionEvidence`, `buildV4DecisionQuestions`).  
**Model & Endpoint**: `gemini-decision-2` via `v1beta/decisions` — single prefill call per skill, **`0` output tokens** (calibrated choice / binary `noul` probabilities).

### Exact Input (`<skill_package>`)
* **Identity & static summary**: `Name`, `Package Source` (`scriptsCount`, `hasManifest`), `File Tree` (preview), `Script Runtimes`, `Data Providers`, `Outbound Hosts` (top 10), `Static Env Vars`, `Static Warnings`, `Local Write Evidence`, `Broker Order Evidence`, `Security Static Signals`.
* **Current text preview windows**:
  * `<skill_md>`: currently `skillMd.slice(0, 5000)` with `truncated_for_preview` and `total_chars` attributes.
  * `<primary_script>`: highest-scored entry script `slice(0, 4000)` with `loc`, `truncated_for_preview`, `total_chars`.
  * `<secondary_script>`: second script `slice(0, 1000)` when present.
  * *(See §9 for the proposed 32 KB Adaptive Full-Package Input upgrade under review.)*

### Exact Questions, Decision Rules & Output Columns
| Question Key | Type | Threshold / Rule | Target DB Column(s) |
| :--- | :--- | :--- | :--- |
| `is_investment`, `is_substantive` | `noul` | Admission gate: `>= 0.50` AND `>= 0.40` (else purged into `excluded_fingerprints`) | Admission / `excluded_fingerprints` |
| `primary_language` | `choice` | Reconciled with script/character heuristics | `objects.language` |
| `requires_credentials` × `pricing_model` | `choice` × `choice` | Masked 6-cell Bayesian joint argmax + static paywall guard (`hasPaywallGate -> paid`) + post-grounding upgrade | `object_versions.access_tier` (`free`, `free_with_key`, `freemium`, `paid`) |
| `execution_mode` | `choice` | Static guardrails enforce `runnable_script` when `scriptsCount > 0` | `object_versions.execution_mode` |
| `data_input` | `choice` | MECE 4-way (`built_in_fetcher`, `requires_user_data`, `hybrid`, `none`) | `object_versions.data_input` |
| `mutation_scope` | `choice` | Static `hasBrokerOrders`/`hasExternalMutations` -> `external_mutation`; uninspected scripts -> `unverified` | `object_versions.mutation_scope` |
| `live_trading` | `choice` | Neutral capability state (`none`, `paper_or_backtest`, `live_broker_order`, `unverified`; `0` search penalty) | `object_versions.live_trading` |
| `has_security_risk` | `noul` | `>= 0.75` OR `staticFacts.securitySignals.length > 0` -> `suspicious`; uninspected scripts -> `uninspected`; else `clean` | `object_versions.security_status` |
| `implementation_quality` *(when `scriptsCount > 0` and ZIP inspected)* | `choice` | `code_implementation`, `doc_code_mismatch` (forced if hardcoded local path), `stub_or_mock`; `no_code` if `scriptsCount === 0`; `uninspected` if ZIP not inspected | `object_versions.implementation_quality` |
| `mkt_*` (8 markets) | `noul` | Threshold `>= 0.55`; 0 or `>= 4` specific markets collapse to `["GLOBAL"]` | `object_versions.markets` |
| `asset_*` (10 assets) | `noul` | Multi-label threshold `>= 0.55` | `object_versions.asset_classes` |
| `fam_*` (`INVESTMENT_PHILOSOPHY_TAXONOMY`, 9 styles incl. `quantitative`) | `noul` | Multi-label threshold `>= 0.55`; fallback `["Neutral"]` | `object_versions.investment_philosophy` |

* **Auxiliary Decision API Call (Rare — Cross-Platform Version Resolution)**: `src/core/version-resolver.ts` calls `gemini-decision-2` (`same_skill_lineage >= 0.92`) only when a newly crawled skill fails deterministic matching (`sourceKey`, `cleanPackageSha256`, `skillMdSha256`, normalized URL) yet shares a non-boilerplate file hash, non-generic `frontmatter.name`, or embedding cosine `>= 0.92` with an existing object.

---

## 4. Offline AI Call 2 — Generative Metadata & Startup IO (`gemini-3.5-flash-lite`)

**Code**: `src/pipeline/process-v4.ts` (`buildV4TextPrompt`, `callGeminiFlashLite`), `src/core/gemini-client.ts` (`extractStructuredJson`).  
**Model & Effort**: `gemini-3.5-flash-lite` via `v1/interactions` (`store: false`, structured JSON schema) with **no `thinking_level` override** (API default / low-latency effort, ~1.4s median, ~350 output tokens). Supports pluggable offline alternatives (`--llm-model` / OpenAI- or Anthropic-compatible providers).

### Exact Input (`buildV4TextPrompt`)
* **Locked Decision context** (single header line so prose stays consistent): `executionMode`, `dataInput`, `accessTier`, `implementationQuality`, `securityStatus`, `language`.
* **Current `<skill_package>` payload**: `Name`, `Existing Summary`, `Files` (top 25), `Static Env Evidence`, `Static Warnings`, `Data Providers`, `Gated Domains`, `Security Static Signals`, `Static CLI / Input Clues`, `Static Output Clues`, `<skill_md>` (`slice(0, 5000)`), and `<primary_script>` (`slice(0, 4000)`).
  * *(See §9 for the proposed 32 KB Adaptive Full-Package Input removing `Existing Summary`, adding `envSnippets`/`securitySnippets`/`osBlockers`/`externalDependencies`/`knownScriptPaths`, and upgrading `SKILL.md` + multi-script packing.)*

### Exact 10 Output JSON Fields & Strict MECE Boundaries
All string fields are written in canonical concise **English** regardless of source language. Post-processing enforces word-boundary truncation (`truncateAtWordBoundary`) and deterministic grounding.

| # | Output Field | Trigger Condition | Max Length / Cap | Strict Responsibility & Non-Overlap Rule |
| :---: | :--- | :--- | :--- | :--- |
| 1 | `summary` | Always | `<= 260` chars *(DB `CHECK`)* | 1 factual English sentence stating what the skill does. |
| 2 | `expectedInput` | Always | `<= 200` chars *(DB `CHECK`)* | What caller/container must provide to start (`""` if unspecified). |
| 3 | `sampleInput` | Always | `<= 260` chars *(DB `CHECK`)* | 1 concrete starter input grounded in docs/CLI clues (never `--help`; `""` if ungrounded). |
| 4 | `expectedOutput` | Always | `<= 200` chars *(DB `CHECK`)* | Deliverable **only** when explicitly evidenced in docs/code (`""` otherwise — never guessed). |
| 5 | `capabilities[]` | Always | `<= 5` × `<= 200` chars | Concrete factual capability bullets. |
| 6 | `limitations[]` | Always | `<= 3` × `<= 200` chars | **Normal operational constraints & prerequisites only** (OS/terminal limits, market scope, API quota, data delay). **Must NOT repeat `securityNote` or `docCodeDriftNote`.** |
| 7 | `docCodeDriftNote` | **Only** if `doc_code_mismatch` or `stub_or_mock` (else `""`) | `<= 260` chars *(DB `CHECK`)* | **Code-vs-doc contradiction or stub defect only** (missing advertised script, hardcoded private path, fake mock output). **Must NOT cover security threats or normal API keys.** |
| 8 | `securityNote` | **Only** if `securityStatus === "suspicious"` (else `""`) | `<= 260` chars *(DB `CHECK`)* | **Malicious/covert/high-risk security behavior only** (exfiltration, prompt injection, remote self-overwrite, obfuscated payload, phishing, unauthorized transfers). |
| 9 | `credentials[]` | **Only** if `envEvidence`, `gatedCodeDomains`, or `accessTier !== "free"` (else `[]`) | Grounded by `groundCredentials()` | **Legitimate third-party API keys / cookies / OAuth only**. Any `envVar` absent from static package evidence is deterministically dropped before storage. |
| 10 | `quickStartHints[]` | **Only** if `scriptsCount > 0` (else `[]`) | `<= 2` × `<= 240` chars | Grounded by `groundQuickStartHints()` against `knownScriptPaths` and shell-command allowlist. |

---

## 5. Offline AI Call 3 — Document Embedding (`gemini-embedding-2`)

**Code**: `src/core/schema-v4.ts` (`buildV4EmbeddingDocument`, `distillSkillMd`), `src/core/gemini-client.ts` (`embedText`, `quantizeInt8`).  
**Model & Endpoint**: `gemini-embedding-2` (`v1beta:embedContent`, `outputDimensionality: 768`, L2-normalized).

### Exact Input (`title: <name> | text: <lines>`)
1. `summary` (canonical English)
2. `Expected input: <expected_input>` *(when non-empty)*
3. `Capabilities: <capabilities>` *(when non-empty)*
4. `Markets: <readable labels>` *(e.g. `Japan (JP)`)*
5. `Asset classes: <readable labels>` *(e.g. `REIT / real estate investment trusts`)*
6. `Investment philosophy: <non-Neutral list>` *(including `quantitative`)*
7. `Data sources: <deduplicated dataProviders + top 6 envVars>`
8. `Execution profile: <readable executionMode; dataInput; accessTier>`
9. `Details:\n<distillSkillMd(skill_md, 5000)>`:
   * Linear-time $O(n)$ noise stripping (`80 KB` raw cap, strips YAML frontmatter, fenced code blocks, images/badges, raw URLs while preserving anchor text, HTML tags, table dividers, and boilerplate headings such as Installation/Setup/License/Changelog/Disclaimer in EN & ZH).
   * Exact-fit fast path when cleaned text `<= 5,000` chars (~61% of corpus verbatim).
   * Otherwise reserves `<= 35%` for `#`/`##`/`###` headings and distributes the rest via weighted water-filling (`1.5×` opening section, `1.0×` others, `MIN_BODY_CHARS_PER_SECTION = 40`, complete sentences).

### Explicit Exclusions (Intentional)
* **Excludes** `limitations`, `warnings`, `doc_code_drift_note`, `security_note` (prevents negation false positives in vector similarity), `sample_input`, `expected_output` (already covered by `expected_input` + `capabilities` + distilled `SKILL.md`), and raw source code.

### Exact Output
* Stored in `objects.embedding` as a **`772`-byte BLOB** (`4`-byte Float32 scale header + `768` signed Int8 values, enforced by SQLite `CHECK (length(embedding) = 772)`).

---

## 6. Online AI Call 4 — Query Embedding & Stage 1 Recall (`gemini-embedding-2`)

**Code**: `src/core/search-engine.ts` (`getQueryEmbedding`, `buildPool`, `matchesDocEntity`).  
**Model & Endpoint**: `gemini-embedding-2` (`v1beta:embedContent`, 768d), **1 call per unique normalized query**, cached in a bounded 5-minute LRU cache (`queryEmbedCache`).

### Exact Input & Scoring
* **Query text**: `task: search result | query: <trimmed query>` (`<= 300` chars).
* **Hard pre-filter**: Excludes `security_status === "suspicious"` and `implementation_quality === "stub_or_mock"`, plus any REST/CLI structured filters (`market`, `assetClass`, `family`, `contentType`, `accessTier`, `authTier`, `language`, `updatedWithin`).
* **Local Int8 cosine**: `dotInt8(queryVec, doc.embedding)` against all eligible skills in memory (`< 5 ms` for 10,000 rows).
* **Reverse structured entity boost (`+0.06`)**: Applied when the query explicitly names a skill's `dataProviders`, `envVars`, or exact title/slug with word-boundary matching (zero cross-lingual FTS5 bias).
* **Recall gate**: Keeps candidates with `cosine >= 0.42` OR `entityHit === true`, sorted descending, top **`500`** cached as the session pool `P`.
* **Offline degraded mode**: If `GEMINI_API_KEY` is absent or budget/network fails, degrades automatically to filtered SQLite FTS5 BM25 (`objects_fts`, still excluding `suspicious` and `stub_or_mock`).

---

## 7. Online AI Call 5 — Stage 2 Precision Rerank & Abstention (`gemini-decision-2`)

**Code**: `src/core/search-engine.ts` (`verifyWindow`, `formatVerifyCandidateLine`).  
**Model & Endpoint**: `gemini-decision-2` (`v1beta/decisions`), **1 prefill call per 36-candidate window** (~7.5k–8.5k input tokens, **`0` output tokens**, lazy per-page verification capped at `<= 3` Decision calls per request).

### Exact Input per Candidate (`formatVerifyCandidateLine`)
Compact single-line structured digest for each of the 36 candidates in the current window:
* `name`, `mode`, `data`, `scripts`, `impl` (`implementationQuality`), `access`, `lang`, `mkt`, `asset`, `phil` (`investmentPhilosophy`), `trade` (`liveTrading` when non-`none`), `providers` (top 4), `env` (top 4), `summary` (`<= 240`), `in:` (`expectedInput`, `<= 160`), `cap:` (top 5, `<= 240`), `lim:` (top 3, `<= 180`), and **`md:`** (`distillSkillMd(skill_md, 300)` — compact `Topics:` outline + opening sentence).

### Exact Decision Rubric & Post-Scoring Output
* **Precision rubric**: Scores binary `noul` relevance (`0..1`) against the user's stated goal, enforcing strict asset-class exclusion (e.g., equity-only skill fails an options query), recognizing broader parent-sector specialists for sub-sector queries (e.g., semiconductor specialist for HBM/DRAM), and penalizing candidates whose `lim:` directly contradicts user constraints.
* **Survivor threshold**: `likelihood >= 0.68`.
* **Deterministic quality demotion** (ranking sort key only; raw calibrated `likelihood` stays truthful):
  * `doc_code_mismatch`: `-0.10`
  * `uninspected`: `-0.03`
  * `code_implementation` / `no_code`: `0`
* **Abstention**: If Window 1 yields `0` survivors, returns `abstained: true` with up to 5 highest-scoring sub-threshold `nearMatches` and `abstentionHint`.

---

## 8. Online Card Projection (`inspect_skills` / Web UI — `0` AI Calls)

**Code**: `src/core/schema-v4.ts` (`projectSkillCardFromV4`), `src/core/skill-card.ts` (`renderMiniSkillCardMarkdown`), `src/server/mcp.ts`.

* **Zero LLM / API calls at read time** (`< 0.1 ms/card`).
* Projects canonical SQLite columns (`objects`, `object_versions`, `object_sources`) directly into:
  1. Compact single-channel JSON triage cards (`search_skills`)
  2. Single-channel 4-section Mini Skill Card Markdown (`inspect_skills`, tailored to the caller's `agent` ID)
  3. Structured REST JSON responses (`/api/objects/*`, `/objects/*`, `/skills/*`)

---

## 9. Pending Single-Pass 1 MB Architecture Experiment (Replacing Offline Decision API)

Empirical profiling of `skills-v3-dev2000.db` (2,000 real skills) shows:
* `SKILL.md` length: **p50 = 5,723 chars**, p75 = 10,034, p90 = 18,908 (**56.2%** exceed `5,000` chars).
* Full uncompressed package text (`SKILL.md` + all scripts + companion docs + configs, excluding binaries/vendor/lockfiles): **`<= 1 MB` covers ~97.5% of all skills** (`1,954 / 2,000`). Only **~2.5%** exceed `1 MB` (dominated by multi-MB reference books, static JSON dumps, or 100–750 script monorepos).

To evaluate removing the offline Decision API call (eliminating dual-pass input duplication and Decision-vs-LLM drift while keeping online Stage 2 Decision API reranking), the single-pass offline design uses a pure **after-unzip `1 MB` (`1,000,000` bytes)** split:

1. **Common Header (`<static_audit>`, no Decision API dependency)**:
   * Basic facts (`Name`, `Package Source`, `scriptsCount`, `hasManifest`, `totalFiles`, `totalTextBytes`, `knownScriptPaths` up to 60; omits noisy crawler `Existing Summary`).
   * Full-ZIP static anchors: `Script Runtimes`, `OS Blockers`, `External Deps`, `Data Providers`, `Outbound Hosts` (top 15), `Gated Domains`, `Static Env Evidence` + `envSnippets`, `Static Warnings`, `Local Write / Broker Order Evidence`, `Security Static Signals` + `securitySnippets`, full-script `Static CLI / Input Clues` + `Static Output Clues`.
2. **Path A — After-Unzip Text `<= 1 MB` (~97.5% of skills)**:
   * Include **every** non-vendor/non-lockfile text and code file **100% verbatim** (`SKILL.md` -> manifests/configs -> all scripts -> all companion docs -> small configs). Zero compression, zero sampling.
3. **Path B — After-Unzip Text `> 1 MB` (~2.5% giant packages; packed up to `1 MB` with unused tier budget rolling forward)**:
   * **Tier 1 (`SKILL.md`, up to `150 KB`)**: `<= 150 KB` (99.9% of skills) 100% verbatim; `> 150 KB` -> head `80 KB` raw + `distillSkillMd(remainder, 70 KB)`.
   * **Tier 2 (Manifests & Auth Configs, up to `30 KB`)**: `requirements*.txt`, `pyproject.toml`, `package.json`, `clawhub.json`, `skill.json`, `.env.example`, `install.sh` verbatim.
   * **Tier 3 (Business Scripts, up to `600 KB`, ranked by output relevance)**: `+1000` security/hardcoded-path/broker/external-mutation hit -> `+500` filename referenced in `SKILL.md` -> `+300` CLI entrypoint (`argparse`/`click`/`__main__`/`sys.argv`/named `main`/`cli`/`run`/`fetch`) -> `+100` env-var/financial API call -> `+10` remaining scripts + up to 2 smallest scripts (stub detection). Oversized single scripts (`> 60 KB`) take head `36 KB` + tail `16 KB` + `±10`-line windows around security/env/order matches.
   * **Tier 4 (Companion Docs `references/*.md` / `docs/*.md` / `prompts/*.txt`, up to `180 KB`)**: security-triggered docs verbatim/match-window first; remaining docs verbatim if they fit, else proportional `distillSkillMd` across files.
   * **Tier 5 (Small Configs `.yaml`/`.toml`/`.json`, remaining up to `40 KB`)**: omit any `.json`/`.csv` data dump `> 10 KB` with a 1-line manifest note.
4. **Unified Single-Pass Output Schema (22 fields, ~450–650 output tokens)**:
   * Emits admission (`isInvestment`, `isSubstantive`), `language`, `executionMode`, `dataInput`, atomic `credentialRequirement` × `serviceTier` (deterministically mapped via the locked 6-cell matrix + static paywall guard to `accessTier`), `markets`, `assetClasses`, `investmentPhilosophy`, `securityStatus` + `securityNote`, `implementationQuality` + `docCodeDriftNote`, `mutationScope`, `liveTrading`, plus all 8 prose/IO/credential/hint fields (`summary`, `expectedInput`, `sampleInput`, `expectedOutput`, `capabilities`, `limitations`, `credentials`, `quickStartHints`), all validated by deterministic post-LLM guardrails.
