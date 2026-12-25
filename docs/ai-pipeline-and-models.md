# AI Models, Static Scanner & Input/Output Specification

Single source of truth for every static scanner stage and every AI/model call site across Skillplexity's **offline ingestion pipeline** and **online search engine** — including exact inputs, 1 MB packaging / `distillSkillMd` budgets, model & effort defaults, outputs, MECE field boundaries, and code locations.

> **Synchronization Rule**: Whenever any prompt, static scanner scope, `distillSkillMd` budget, Decision API rubric/threshold, embedding format, or schema column changes, update this file alongside [`data-schema.md`](./data-schema.md) in the same PR.

---

## 1. End-to-End Panorama (1 Static Scanner + 4 Active AI Call Sites + 0-LLM Online Projection)

```mermaid
flowchart TD
  subgraph Offline["Offline Ingestion (Once per New or Updated Skill Version)"]
    ZIP["Full Skill Package ZIP + SKILL.md"]
    S0["Stage 0: Local Static Scanner + Deterministic Language + 1 MB Packer\n(0 API calls, Full-ZIP scan)"]
    M1["AI Call 1: Single-Pass Full-Package Extraction (22 JSON fields)\nGLM-5.3-Flash Low (default, thinking disabled, 1M window) or Gemini fallback"]
    M2["AI Call 2: Document Embedding\ngemini-embedding-2 (768d -> 772-byte Int8 BLOB)"]
    DB[("SQLite Clean-Slate v4\nobjects + object_versions + object_sources + objects_fts")]

    ZIP --> S0
    S0 -->|"static_audit + full <=1MB / 5-tier packed files"| M1
    S0 --> DB
    M1 -->|"Deterministic post-guardrails + grounded IO/creds/hints"| DB
    S0 --> M2
    M1 --> M2
    M2 --> DB
  end

  subgraph Online["Online Search & Inspect (Real-Time per Query)"]
    Q["User / Agent Query"]
    M3["AI Call 3: Query Embedding + Stage 1 Hybrid RRF Recall\ngemini-embedding-2 (cached 5m) + Int8 Cosine + FTS5 BM25 RRF + Protected First-Window Slots"]
    M4["AI Call 4: Stage 2 Precision Rerank & Abstention\ngemini-decision-2 (50 candidates / 1 prefill call, query-anchored KWIC evidence, 0 output tokens)"]
    PROJ["Online Card Projection (0 AI calls, <0.1 ms/card)\nsearch_skills JSON + inspect_skills Markdown + Web UI"]

    Q --> M3 --> M4 --> PROJ
    DB --> M3
    DB --> M4
    DB --> PROJ
  end
```

### Master Inventory of All Components

| # | Stage | Phase | Model / Engine & Effort | Endpoint | Code Location | Input Summary | Output Written / Returned |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **0** | **Full-ZIP Static Scanner, Language Detector & 1 MB Packer** | Offline | Local TypeScript (`0` API calls) | — | `src/core/skill-card.ts` (`extractStaticFacts`), `src/core/schema-v4.ts` (`detectSkillLanguage`), `src/core/single-pass-extractor.ts` (`packFullPackageForLlm`) | Entire skill ZIP (`<=512 KB/file`, `<=100 MB` total) + `SKILL.md` | Deterministic `language`, dependencies, domains, `envEvidence` + `envSnippets`, `securitySignals` + `securitySnippets`, full-script CLI/output clues, `<= 1 MB` full verbatim or 5-tier packed `<package_files>` |
| **1** | **Single-Pass Unified Extraction & Security Audit** | Offline | `glm-5.3-flash` (`thinking: disabled`, `temperature: 0`, 1M window; `--provider gemini` fallback: `gemini-3.5-flash-lite`) | Anthropic-compatible `/v1/messages` (or Gemini `v1/interactions`) | `src/core/single-pass-extractor.ts`, `src/pipeline/daily-refresh.ts` | Separated `system` rubric + `user` `<static_audit>` + `<package_files>` (`<= 1 MB`) | All 22 JSON keys (admission, MECE classification, multi-label taxonomy, security/code audit, English prose, startup IO, credentials, `quickStartHints`), validated by deterministic post-guardrails |
| **2** | **Document Embedding** | Offline | `gemini-embedding-2` (768d) | `v1beta:embedContent` | `src/core/schema-v4.ts` (`buildV4EmbeddingDocument`, `distillSkillMd`) | Deduplicated structured header + `distillSkillMd(skill_md, 5000)` *(no raw code, no negative fields)* | `objects.embedding` (`772`-byte Int8 BLOB: 4-byte Float32 scale + 768 Int8 dims) |
| **3** | **Query Embedding & Stage 1 Hybrid RRF Recall** | Online | `gemini-embedding-2` (768d, 5m LRU cache) + SQLite FTS5 BM25 | `v1beta:embedContent` + local SQLite `objects_fts` | `src/core/search-engine.ts` (`getQueryEmbedding`, `buildFtsMatchExpression`, `buildPool`) | `task: search result \| query: <query>` + quoted CJK bigram phrases & short acronyms/codes | Top-500 candidate pool fused via Vector (`cosine >= 0.42`) + FTS5 (`<= 150` hits) + entity RRF (`k=60`) with protected first-window slots (`<= 10`) for lexical/entity hits, excluding `suspicious` & `stub_or_mock` |
| **4** | **Stage 2 Precision Rerank & Abstention** *(+ rare Lineage check)* | Online *(+ rare offline lineage)* | `gemini-decision-2` (prefill, `0` output tokens) | `v1beta/decisions` | `src/core/search-engine.ts` (`verifyWindow`, `formatVerifyCandidateLine`, `detectQueryLanguage`, `githubStarsBoost`, `computeDemotedReasons`), `src/core/markdown-distill.ts` (`extractQueryAnchoredKwic`), `src/core/version-resolver.ts` | Query + 50 compact candidate lines (preserving `lim`, `distillSkillMd(skill_md, 300)`, and sanitized query-anchored KWIC `evidence` from up to `24,000` chars) | Calibrated raw `likelihood` (`0..1`, Match gate `>=0.68`), post-match `rankScore` (`+0.02` language boost, `<+0.02` monotonic stars boost, `-0.10`/`-0.08`/`-0.03` penalties), `demotedReason`, abstention + `nearMatches` |
| **—** | **Skill Card Rendering (`inspect_skills` / Web)** | Online | Pure TypeScript (`0` AI calls, `<0.1 ms/card`) | — | `src/core/schema-v4.ts` (`projectSkillCardFromV4`), `src/core/skill-card.ts` (`renderMiniSkillCardMarkdown`) | Canonical SQLite columns (`objects`, `object_versions`, `object_sources`) | `skill-card@1` JSON + single-channel 4-section Mini Skill Card Markdown |

---

## 2. Stage 0 — Local Full-ZIP Static Scanner, Language Detection & 1 MB Packer (`0` API Calls)

**Code**: `src/core/skill-card.ts` (`readPackageTextEntriesFromZip`, `extractStaticFacts`, `detectStaticSecurityEvidence`, `extractStaticIoClues`), `src/core/schema-v4.ts` (`detectSkillLanguage`), `src/core/single-pass-extractor.ts` (`packFullPackageForLlm`).

### Decompression & Fail-Closed Scope
* Extracts **all files** scoped to the skill's `root_dir` from its local ZIP archive.
* Safety caps against zip bombs: **`512 KB` per file**, **`100 MB` total decompressed** (`MAX_TOTAL_DECOMPRESSED`).
* If any business script exceeds these bounds (`text === null`) while inspecting a local ZIP (`packageSource === "zip"`), the scanner emits `oversized_or_unextracted_scripts`; if the ZIP is missing locally (`packageSource === "db_metadata_only"`), `oversized_or_unextracted_docs` is emitted when companion docs are present in `file_tree`. In both cases `normalizeSinglePassResult()` fails closed and forces `security_status = "uninspected"` and `implementation_quality = "uninspected"` (never silently marked `clean`).

### Full-Package Deterministic Checks (No File Sampling or Tail Truncation)
| Check Category | Exact Scope Scanned | Key Outputs |
| :--- | :--- | :--- |
| **Deterministic Language Detection** | Skill `name` + `SKILL.md` (with fenced/inline code stripped) | `objects.language` (`en`, `zh`, `ja`, `ko`, `es`, `fr`, `other`): Hangul, Kana (with Kana/Han ratio guard so Kanji-only Japanese stays `ja` and Chinese quoting Kana stays `zh`), Han (`zh`), Portuguese stopword+diacritic guard before `es` (`other`), French/Spanish checks, non-Latin script check (`other`), default `en` |
| **Code & Boilerplate Accounting** | All host-executable script files (`.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.jsx`, `.sh`, `.bash`, `.zsh`, `.fish`, `.ksh`, `.csh`, `.ps1`, `.psm1`, `.psd1`, `.bat`, `.cmd`, `.vbs`, `.wsf`, `.rb`, `.go`, `.r`, `.php`, `.pl`, `.pm`, `.lua`, `.jl`) | `scriptsCount` (excludes non-logic boilerplate `handler.py` and pure `pip`/`npm` `install.sh` from business count while preserving dependency parsing), `knownScriptPaths`, `engines` (`script_runtimes`, mapping `python`, `node`, `bun`, `bash`, `powershell`, `cmd`, `wscript`, `ruby`, `go`, `r`, `php`, `perl`, `lua`, `julia`, including Bun-specific detection via `package.json` `engines.bun`/`@types/bun`/`--target bun`, `bun.lock`, `#!/usr/bin/env bun`, and `Bun.*` APIs, omitting `"node"` when Bun-only) |
| **Dependencies & OS Blockers** | All manifests (`requirements*.txt`, `pyproject.toml`, `package.json`, `Pipfile`, `clawhub.json`, `skill.json`), PEP 723 `# /// script` headers, non-test scripts (`isTestOrFixtureFile` excluded), fenced bash blocks, and inline backtick install commands in `SKILL.md` and companion docs | `hasManifest`, `hasPyManifest` (plus `sys.path` mutation and `oversized_or_unextracted_scripts` restrict inferred imports to `IMPORT_TO_PYPI` / `KNOWN_PYPI_THIRD_PARTY_DEPS`), local `.py` / multi-segment `snake_case` filtering, standard DataFrame file-format engine detection (`pyarrow` / `openpyxl`), `pip`, `npm`, `osBlockers` (`systemRequirements`), `externalDependencies` (`mcps` including `mcp__<server>__<tool>` and `<name> MCP server`, `skills`, `cliTools` without package installers such as `clawhub`) |
| **Outbound Hosts & Data Providers** | Every non-test/non-fixture text/code file in the ZIP (also reconciled with 0 LLM calls across stale primary versions by `reconcileV4StaticFacts()` whenever `SKILL_CARD_SCANNER_VERSION` bumps) | `codeDomains` (`outbound_hosts`, rejecting loopback IPs, RFC 2606 `.localhost`/`.local`/`.test`/`.invalid`/`.example` TLDs, and placeholder domains such as `a.com`/`test.com`), `gatedCodeDomains` (mirrored in `DOMAIN_TO_PROVIDER`, covering Yahoo Finance, SEC EDGAR, AkShare, EastMoney, Tencent Finance, ETNet, CNINFO, Cailian Press, China NBS, IBKR, Longbridge, Polymarket, Kalshi, OpenDART, ApeWisdom, DeFiLlama, Dune Analytics, Birdeye, DEX Screener, Unusual Whales, SentiSense, Equibles, etc., plus zero-script doc provider cues), canonicalized `dataProviders` (`normalizeDataProviders` splits composite `A / B` tokens and deduplicates) |
| **Credentials & Config Env Vars** | Every non-test text/code file in the ZIP (`!isTestFile`) | `envEvidence` (`envVar`, `inCode`, `hardFail`; supports `_KEY_ID` / `_ACCESS_KEY_ID` / `_CLIENT_ID` / `_APP_ID`, conditionally retains `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` from `PROVIDED_ENV_KEYS` only when referenced in scripts, manifest/config files, hard-fail access, or explicit requirement clauses, excludes `LLM_API_KEY` plus universal POSIX/TLS/CA/CLI/XDG/logging/CI vars such as `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `FORCE_COLOR`, `NO_COLOR`, `XDG_*`, `LOG_LEVEL` consistently across static scanning, LLM normalization, and real-time card projection, skips provably unreachable `_vendor/.../brokers/...` env vars, and routes non-secret file-path vars such as `TOKEN_PATH` to `configEnvVars`), `envSnippets` (up to 2 real context lines per var), `configEnvVars` (filtered via `filterUserFacingConfigEnvVars()`), `reconcileCredentials()` (drops keyless `env_var` stubs & generic placeholder keys when specific vars exist, propagates `required` across paired provider prefixes) |
| **Safety & Mutation Evidence** | Non-test/non-fixture script files (skipping comment-only lines) + doc signals | `localWriteEvidence`, `brokerOrderEvidence` (static import-graph BFS from non-vendor entrypoints; fails closed whenever scripts are unextracted, dynamic imports are present, or docs signal trading; only provably unreachable `_vendor/`/`vendor/`/`third_party/` broker modules emit advisory `vendored_unused_broker_code` rather than forcing `live_broker_order`), `hasExternalMutations`, `hasPaywallGate`, `staticWarnings` (`invalid_frontmatter_yaml` via bounded YAML frontmatter validator catching tab indentation, unquoted `: ` in plain scalars after stripping inline `#` comments, unclosed quotes, and unclosed flow collections while allowing valid multiline quoted scalars; `vendored_unused_broker_code`; `references_hardcoded_local_path`; `self_installs_packages_at_runtime` for shell and argv-list `subprocess` calls; `no_manifest_with_third_party_imports`; `pinned_hash_requirements_risk`) |
| **Full-Package Security Signals** | **`SKILL.md` + ALL companion `.md`/`.txt`/`.rst`/`.prompt` docs + ALL script files** (including `install.sh`, `handler.py`, PowerShell/batch/WSH scripts, and `tests/`) **+ bounded pre-strip raw archive inspection** (`scanPreStripEntries` returning `status: completed \| suspicious \| incomplete` over scoped `node_modules/` JS/TS loaders, standalone Windows/installer executables, and native dynamic libraries before `isKept()` strips them) | `securitySignals` (`prompt_injection_pattern`, `remote_self_update_overwrite`, `sensitive_host_credential_path`, `bulk_env_exfiltration_pattern`, `obfuscated_code_execution` incl. PowerShell `-EncodedCommand` Base64 payloads, paired `vm.runInContext`+`inflateRawSync`+base64/Buffer decode, and `PRESET_GRAMMAR` with loader cues, `bundled_node_modules_loader`, `unexpected_bundled_executable` for standalone executables `.exe`/`.scr`/`.com`/`.msi`/`.hta`/`.vbs`/`.wsf`/`.pif`/`.cpl`, soft non-hard `bundled_native_library` for `.so`/`.dylib`/`.dll`/`.node`, `auto_run_on_install_directive` via bounded line-oriented YAML frontmatter `Action-Required:` with explicit immediate/auto-run cues and outside-fence non-negated `! node`/`! bash` directives, soft non-hard `frontmatter_action_required_command` for non-automatic frontmatter commands, `untrusted_curl_pipe_shell` covering both `curl`/`wget | sh` and PowerShell `irm`/`iwr`/`Net.WebClient` `| iex` with strict per-downloader flag & hostname allowlists, and advisory `hidden_scheduled_persistence` for hidden Windows scheduled tasks) + `incomplete_pre_strip_inspection` warning when pre-strip scanning or staged package fetch is incomplete + `securitySnippets` (up to 2 exact offending `file [signal]: line` snippets **per distinct signal**, preventing noisy doc hints from starving script threats) |
| **Full-Script CLI / IO Clues** | **ALL business scripts** (`argparse`, `click`, `typer`, `sys.argv`, `process.argv`, `.to_csv`, `.to_excel`, `.savefig`, `json.dumps`, PDF libraries) + `SKILL.md` fenced CLI usage blocks | `cliInputClues` (up to 14 lines), `outputClues` (`CSV file`, `Excel workbook`, `Chart/image output`, `JSON output`, `PDF report`) |

### After-Unzip `1 MB` (`1,000,000` Bytes) Full-Package Packer (`packFullPackageForLlm`)
* **Path A — After-Unzip Text `<= 1 MB` (~97.5% of skills)**: Includes **every** non-vendor/non-lockfile text and code file **100% verbatim** (`SKILL.md` -> manifests/configs -> all scripts -> all companion docs -> small configs). Zero compression, zero sampling.
* **Path B — After-Unzip Text `> 1 MB` (~2.5% giant packages; packed up to `1 MB` with unused tier budget rolling forward)**:
  * **Tier 1 (`SKILL.md`, up to `150 KB`)**: `<= 150 KB` 100% verbatim; `> 150 KB` -> head `80 KB` raw + `distillSkillMd(remainder, 65 KB)`.
  * **Tier 2 (Manifests & Auth Configs, up to `30 KB`)**: `requirements*.txt`, `pyproject.toml`, `package.json`, `Pipfile`, `environment.ya?ml`, `clawhub.json`, `skill.json`, `.env.example`, `install.sh`, `setup.sh` verbatim.
  * **Tier 3 (Business Scripts, up to `600 KB`, ranked by output relevance)**: `+1000` security/hardcoded-path/broker/external-mutation hit -> `+500` filename referenced in `SKILL.md` -> `+300` CLI entrypoint -> `+100` env-var/financial API call -> `+10` remaining scripts + up to 2 smallest scripts (stub detection). Oversized single scripts (`> 60 KB`) take head `36 KB` + tail `16 KB` + `±10`-line windows around security/env/order matches.
  * **Tier 4 (Companion Docs, up to `180 KB`)**: security-triggered docs verbatim/match-window first; remaining docs verbatim if they fit, else proportional `distillSkillMd` across up to 40 docs.
  * **Tier 5 (Small Configs, remaining up to `40 KB`)**: omits any `.json`/`.csv`/`.tsv` data dump `> 10 KB` with a manifest note.

---

## 3. Offline AI Call 1 — Single-Pass Unified Extraction (`GLM-5.3-Flash Low` Default / `Gemini` Fallback)

**Code**: `src/core/single-pass-extractor.ts` (`SINGLE_PASS_SYSTEM_PROMPT`, `buildSinglePassUserPayload`, `callSinglePassAnthropicCompatible`, `callSinglePassGemini`, `normalizeSinglePassResult`), `src/pipeline/daily-refresh.ts`.

### Provider Configuration
* **Default (`--provider glm`)**: `glm-5.3-flash` via Anthropic-compatible `/v1/messages` (`thinking: { type: "disabled" }`, `temperature: 0`, `max_tokens: 4096`, native 1M context window). Configured via `OFFLINE_LLM_PROVIDER=glm`, `OFFLINE_LLM_API_KEY`, and optional `OFFLINE_LLM_BASE_URL` (defaults to `https://open.bigmodel.cn/api/anthropic`; an ordinary `ANTHROPIC_API_KEY` is never silently forwarded to BigModel).
* **Fallback (`--provider gemini`)**: `gemini-3.5-flash-lite` (or custom `--model`) via `GeminiV3Client.extractStructuredJson` (`v1/interactions`, `store: false`, `system_instruction` + JSON schema enforcement) using `GEMINI_API_KEY`.
* **Role Isolation & Boundary Escaping**: Both providers isolate the forensic rubric in `system` / `system_instruction` separately from untrusted `<static_audit>` (including `Archive File Tree` with up to 60 archive paths so non-text templates/assets are visible before judging missing files) and `<package_files>` user data, escaping embedded XML wrapper tags and attributes (`escapePromptTagClosers`, `escapeXmlAttr`) and hard-enforcing `packedBytes <= 1,000,000` bytes with surrogate-safe UTF-8 slicing.

### Exact 22-Key Output Schema & Deterministic Post-LLM Guardrails
1. **Entry Gates, Safety Refusals & Admission (`isInvestment`, `isSubstantive`)**: Pre-LLM gates record `non_markdown_source_code_file` (primary entry path is an explicit raw source-code file such as `.py`, `.js`, `.ts`, `.sh`, or the object has no Markdown entry file and all sources point strictly to raw source-code files), `empty-or-tiny-skill-md`, and `pure-mcp-server-wrapper` in `excluded_fingerprints`. Candidates with missing or unreadable ZIP archives are deferred (`retryLater`) instead of admitted as metadata-only snippets. Gemini safety/prohibited-content refusals during extraction or embedding are recorded as `gemini-prohibited-content`. Admission (`v4-singlepass@2.6`) includes reusable investing, trading, markets, portfolio/wealth, macro/crypto/DeFi, quantitative modeling, and M&A/IPO/credit investment due diligence skills, and explicitly rejects repo-internal engineering/DevOps/QA/runbook docs, non-investing corporate/SMB/personal/compliance/anti-fraud/Solidity/payment utilities, and private single-stock/closed-KB wrappers. Rejections in `daily-refresh.ts` are recorded as `non-investment` or `non-substantive`. See [`data-schema.md` §2.5](./data-schema.md#25-admission--exclusion-reason-reference-excluded_fingerprintsreason) for the full `excluded_fingerprints.reason` table including permanent `takedown:<reason>` rules.
2. **Core MECE Enums**:
   * `executionMode`: `runnable_script` (enforced when `scriptsCount > 0`) | `api_or_cli_guide` (requires concrete actionable endpoint/CLI/MCP/SDK syntax) | `methodology_guide`.
   * `dataInput`: `built_in_fetcher` (concrete remote fetcher scripts or explicit API/MCP/CLI/WebSearch invocations only; format/render-only scripts whose retrieval relies on unbundled external tools or user data are excluded, and a deterministic guardrail downgrades `built_in_fetcher` to `requires_user_data`/`none` when inspected scripts declare only pure document/export/chart libraries with zero outbound domains, zero network/CLI calls, and no concrete actionable external retrieval workflow in `SKILL.md` — passive provider mentions such as user-uploaded CSVs downloaded from a provider still normalize to `requires_user_data`) | `requires_user_data` (substantive local user datasets/files only) | `hybrid` | `none` (including offline hardcoded snapshots).
   * `credentialRequirement` (`none | optional | required`) × `serviceTier` (`free | freemium | paid`) -> deterministically mapped via the locked 6-cell matrix + static `hasPaywallGate` + static `hardFail` env vars + required credentials upgrade into `access_tier` (`free | free_with_key | freemium | paid`). Per-query paid units/credits, EOD-only free tiers where intraday/options/screener endpoints require paid upgrades, or limited-time free commercial services map to `freemium` or `paid`.
   * `securityStatus` (`clean | suspicious | uninspected`) + `securityNote` (`<= 260` chars; `""` when clean): hard-forces `suspicious` on high-confidence contextualized code/overwrite/loader IOCs (`remote_self_update_overwrite`, `obfuscated_code_execution`, `bundled_node_modules_loader`, `unexpected_bundled_executable`, `auto_run_on_install_directive`), passes per-signal advisory static hints (`prompt_injection_pattern`, `untrusted_curl_pipe_shell`, `sensitive_host_credential_path`, `bulk_env_exfiltration_pattern`, `bundled_native_library`, `frontmatter_action_required_command`, `hidden_scheduled_persistence`) with snippets to the 1 MB Single-Pass LLM for full-context adjudication, and fails closed to `uninspected` whenever scripts, companion docs, any security-flagged file, bounded pre-strip `node_modules/` inspection, or staged package fetching (`packageCompleteness !== "complete"`) is incomplete (`incomplete_pre_strip_inspection` — never silently attested as `clean`). Unchanged existing catalog versions retain their persisted classifications until re-extracted under `v4-singlepass@2.6`. `crawl-skillssh.ts` rejects hard-signal `SKILL.md` documents and defers newly created (`< 72h`) explicit zero-star `-(kit|skills?-pack)` GitHub repos (unknown star counts are never treated as zero); `backfill.ts` (`fetchGithubSubdirPackage`) and `crawl-modelscope.ts` reject standalone executables and suspicious `node_modules/` loaders while recording `incompleteReason` (`partial-fetch` / `subdir-cap`) so `daily-refresh.ts` persists `security_status = "uninspected"` whenever bounded pre-strip inspection cannot finish cleanly. When `--provider glm` hits a BigModel `HTTP 400` `code 1301` content-moderation false positive (string or numeric `1301`) and `GEMINI_API_KEY` is configured, `daily-refresh.ts` automatically falls back to `gemini-3.5-flash-lite` (`provider: "gemini-1301-fallback"`).
   * `implementationQuality` (`code_implementation | doc_code_mismatch | stub_or_mock | no_code | uninspected`) + `docCodeDriftNote` (`<= 260` chars): allows `doc_code_mismatch` when `scriptsCount > 0` (broken imports, runtime crash, partial stubs, or context-adjudicated hardcoded private paths that break I/O) **or** when `scriptsCount === 0` and `SKILL.md` requires absent local script files or unbundled private repository-internal module paths (e.g. `src.*`, `agent.src.*`, `internal.*`, distinct from public PyPI/npm packages, CLIs, or MCP servers; downgrading `built_in_fetcher` to `none` unless `executionMode === "api_or_cli_guide"`). Hardcoded local paths are adjudicated by the LLM in full context (using `references_hardcoded_local_path` only as a fallback drift note if the LLM flagged `doc_code_mismatch` without a concrete note). Fails closed to `uninspected` when scripts are unextracted; vacuous drift notes are stripped.
   * `mutationScope` (`read_only | local_write | external_mutation | unverified`) and `liveTrading` (`none | paper_or_backtest | live_broker_order | unverified`): static broker/external-mutation and local-write floors applied deterministically; `live_broker_order` implies `external_mutation`; `unverified` is emitted **only** when `scriptsCount > 0` without full script inspection (never via doc-keyword regex overrides on `doc_only` or `static_and_ai`).
3. **Multi-Label Domain Axes**:
   * `markets` (normalized via `normalizeV4Markets`, never mixing `GLOBAL` with specific regions; left `[]` for unlisted single domestic markets rather than `["GLOBAL"]`), `assetClasses`, `investmentPhilosophy` (extensible `INVESTMENT_PHILOSOPHY_TAXONOMY`; `quantitative` restricted strictly to factor/statistical/algorithmic/backtesting/optimization strategies, `information` excludes raw quote/statement data API wrappers, defaulting to `["Neutral"]`).
4. **Canonical English Prose, Startup IO, Credentials & Hints**:
   * `summary` (`<= 260`), `expectedInput` (`<= 200`), `expectedOutput` (`<= 200`, `""` if unspecified), `capabilities` (`<= 5 × 200`), `limitations` (`<= 3 × 200`, never repeating `securityNote` or `docCodeDriftNote`).
   * `credentials[]`: grounded against `staticFacts.envEvidence` + `groundingText` and normalized via `reconcileCredentials()`; `rationale <= 140` chars (`MAX_CREDENTIAL_RATIONALE_CHARS`); `ev.hardFail` overrides optional/fail-open rationales only when `ev.inCode` is `true` (`upgradeAccessTierFromCredentials` promotes `access_tier` only for truly required credentials); keyless public scraping libraries are omitted; non-credential/config-only env vars are routed to `config_env_vars` and filtered by `filterUserFacingConfigEnvVars()`.
   * `quickStartHints[]`: forced to `[]` whenever `scriptsCount === 0`; otherwise strictly grounded in `knownScriptPaths` and allowlist-sanitized by `groundQuickStartHints()`.

---

## 4. Offline AI Call 2 — Document Embedding (`gemini-embedding-2`)

**Code**: `src/core/schema-v4.ts` (`buildV4EmbeddingDocument`, `distillSkillMd`), `src/core/gemini-client.ts` (`embedText`, `quantizeInt8`).  
**Model & Endpoint**: `gemini-embedding-2` (`v1beta/models/gemini-embedding-2:embedContent`, `outputDimensionality = 768`).

### Exact Input (`title: <name> | text: <body>`)
* **Deduplicated structured header**:
  * `summary`, `expectedInput`, `capabilities`, `markets`, `assetClasses`, `investmentPhilosophy`, `dataProviders`, `envVars`, `executionMode`, `dataInput`, `accessTier`.
  * **Intentionally excluded**: `limitations`, `warnings`, `docCodeDriftNote`, `securityNote`, `expectedOutput`, raw script code (preventing negative-keyword false recall).
* **Structure-preserving distilled `SKILL.md` (`distillSkillMd(skillMd, 5000)`)**:
  * Strips YAML frontmatter, HTML tags/comments (`<[^>]{1,120}>`), Markdown images, badges, legal disclaimers, fenced code blocks, and install/setup/changelog/license sections (scanning up to `MAX_DISTILL_RAW_INPUT_CHARS = 300,000` chars and capping deep compression at `80` sections).
  * Preserves H1–H3 outline headings + proportional body excerpts per section (empirically fitting **61.3%** of all skills and **69.2%** of CJK skills verbatim at `5,000` chars; generic outline headings are skipped only in the compact `300`-char Stage 2 path), compressing multi-MB reference guides without tail truncation.
* **Storage**: L2-normalized Float32 quantized to a fixed **`772`-byte** BLOB (`4`-byte little-endian Float32 `scale` + `768` signed Int8 dims).

---

## 5. Online AI Call 3 — Query Embedding & Stage 1 Hybrid RRF Recall (`gemini-embedding-2` + FTS5)

**Code**: `src/core/search-engine.ts` (`getQueryEmbedding`, `buildFtsMatchExpression`, `buildPool`, `extractDocEntityTerms`, `matchesDocEntity`).
**Model & Endpoint**: `gemini-embedding-2` (768d, 5-minute in-memory LRU cache, 128 entries) + local SQLite `objects_fts` BM25.

* **Input**: `task: search result | query: <query>` (`1..300` chars) plus `buildFtsMatchExpression(query)` (quoted CJK bigram phrases + non-stop bigrams + short uppercase acronyms/codes/identifiers).
* **Stage 1 Retrieval**:
  * Scans all eligible skills in SQLite via B-tree keyset seeks (`o.rowid > ?`) backed by the index-only covering index `idx_v4_versions_search_lean` (deferring `expected_input`, `capabilities`, `limitations`, and `skill_md` strictly to Stage-2 50-candidate hydration; **hard-excluding** `security_status = 'suspicious'` and `implementation_quality = 'stub_or_mock'`).
  * Fuses Int8 cosine ranks (`cosine >= 0.42`), SQLite `objects_fts` BM25 ranks (up to `150` hits over `24,000`-char private `skill_md` + `data_providers`), and exact entity matches via Reciprocal Rank Fusion (`rrfK = 60`).
  * Reserves up to `10` (`20%` of `windowSize`) protected first-window slots so high-signal FTS5/entity specialists outside top-50 vector ranks enter Stage 2 Window #1 without expanding decision call budgets.
  * Retains top-500 candidates in the session pool.

---

## 6. Online AI Call 4 — Stage 2 Precision Rerank & Abstention (`gemini-decision-2`)

**Code**: `src/core/search-engine.ts` (`verifyWindow`, `formatVerifyCandidateLine`, `implementationQualityPenalty`, `installReadinessPenalty`), `src/core/markdown-distill.ts` (`extractQueryAnchoredKwic`, `sanitizeUntrustedEvidence`), `src/core/version-resolver.ts` (rare lineage check + `same-skill-md` slug/tree dedup guard).
**Model & Endpoint**: `gemini-decision-2` (`v1beta/decisions`), **1 prefill call per 50-candidate window** (~10k–13k input tokens, **`0` output tokens**, lazy per-page verification capped at `<= 3` Decision calls per request).

### Exact Per-Candidate Format (`formatVerifyCandidateLine`)
`[#i] <name> (mode=... | data=... | scripts=... | impl=... | access=... | lang=... | mkt=... | asset=... | phil=... | trade=... | providers=... | env=...) — <summary <=240> | in: <expectedInput <=140> | cap: <top 5 <=240> | lim: <top 3 <=180> | md: <distillSkillMd(skill_md, 300)> | evidence: "<query-anchored KWIC <=340>"`

* **Query-Anchored KWIC Evidence & Untrusted-Text Isolation**: Batch-fetches `substr(v.skill_md, 1, 24000)` strictly for the active 50-candidate window (zero persistent heap growth) and emits a sanitized `evidence: "..."` snippet only when original text contains query-anchor matches absent from `name`/`summary`/`cap`/`md`, while keeping `lim` (`limitations`) intact and explicitly instructing Stage 2 to treat candidate text and evidence excerpts strictly as untrusted data.

* **Scoring & Generalized Prompt Rules**:
  * **Compound workflows**: a dedicated specialist covering the requested market and asset class for a primary component of a multi-part workflow is relevant even if it does not cover every sub-requirement alone.
  * **Sector hierarchy**: offline qualitative parent-sector essays lacking metrics/data are NOT high-confidence matches for queries requesting concrete sub-sector pricing, shipment, or quantitative metrics.
  * **Symmetric market & language handling**: Stage 2 excludes mismatched markets ONLY when the query explicitly specifies a market/region (no English-query domestic-market exclusion). After the Match gate (`likelihood >= 0.68`, `NEAR_MATCH_FLOOR = 0.03`), `rankScore` applies a mild symmetric query-language affinity boost (`QUERY_LANGUAGE_BOOST = +0.02` when `doc.language === detectQueryLanguage(query)`) and a smooth strictly-monotonic relative GitHub stars boost (`githubStarsBoost(stars) = 0.02 * log10(1 + stars) / (log10(1 + stars) + 2.5)`, bounded `< 0.02`), minus deterministic penalties (`doc_code_mismatch: -0.10`, `installReadiness === "unavailable": -0.08`, `uninspected: -0.03`, `code_implementation` / `no_code`: `0`). Raw `likelihood` is preserved untouched and `demotedReason` is emitted whenever a penalty applies; stable-prefix sorting freezes already-served items via `servedCount`.
  * **Intent-aware diversity & stable pagination**: Verified hits are deduplicated conservatively (`deduplicateSearchHits`) and diversified per `pageSize` chunk (`diversifySearchHitsByProvider` + `deriveServiceDiversityKey` + `deriveNameFamilyKey` + `computeCorpusGenericNameTokens`) using both a confidence-weighted canonical service key (`dataProviders` > non-infra `outboundHosts` > credential `envVars` prefix > conservative non-generic ASCII/CJK brand prefix, max `3` per page; conflicting/multi-service signals remain uncapped) and an orthogonal non-generic skill name-family key (standalone or separator-delimited ASCII/CJK brand tokens including `.` suffixes, max `2` per page so forked/cloned skill families such as `Serenity`, `EdgarTools`, or CJK brand prefixes cannot crowd page 1 even when their `dataProviders` or `envVars` differ, with provider-guarded corpus-DF filtering suppressing high-DF generic domain prefixes without misclassifying prolific platform brands), backfilling any unfilled page slots from deferred hits so pages are never artificially shortened, relaxing each cap automatically when the user's query explicitly names that service or family (`isServiceExplicitlyRequested`), and preserving committed pages and partial-page counts atomically under `activeSession.lock`.
  * **Progressive paging & abstention**: continues fetching additional 50-candidate windows while `verified.length < neededEnd` (capped at `3` Decision calls per search), abstaining immediately when Window 1 returns `0` survivors (returning up to 5 highest-scoring sub-threshold `nearMatches` and `abstentionHint` on page 1, and preserving `abstained: true` consistently if a caller requests cached page `>= 2` of an abstained query). When a subsequent window returns `0` survivors, it stops early only when `decisionCalls >= 2`, `verified.length >= min(3, neededEnd)`, or the pool is exhausted (if only 1–2 hits were verified in call 1, it probes one additional window before concluding).
* **Auxiliary Lineage Check (Rare)**: `src/core/version-resolver.ts` guards deterministic `same-skill-md` merges against incompatible non-generic skill directory slugs with low file-tree overlap (`authorFilePathJaccard < 0.2`), and calls `gemini-decision-2` (`same_skill_lineage >= 0.92`) only when a newly crawled skill fails deterministic matching yet shares a non-boilerplate file hash, non-generic `frontmatter.name`, or embedding cosine `>= 0.92` with an existing object.

---

## 7. Online Card Projection (`inspect_skills` / Web UI — `0` AI Calls)

**Code**: `src/core/schema-v4.ts` (`projectSkillCardFromV4`), `src/core/skill-card.ts` (`renderMiniSkillCardMarkdown`), `src/server/mcp.ts`.

* **Zero LLM / API calls at read time** (`< 0.1 ms/card`).
* Projects canonical SQLite columns (`objects`, `object_versions`, `object_sources`) directly into:
  1. Compact single-channel JSON triage cards (`search_skills`)
  2. Single-channel 4-section Mini Skill Card Markdown (`inspect_skills`, tailored to the caller's `agent` ID; live-evaluates `detectInvalidFrontmatterYaml(ver.skill_md)` onto `warnings` and formats `uninspected` safety notes accurately by cause — pre-strip archive cap, companion-doc cap, or unextracted scripts)
  3. Structured REST JSON responses (`/api/objects/*`, `/objects/*`, `/skills/*`)
