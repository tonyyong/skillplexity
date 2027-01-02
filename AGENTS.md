# AGENTS.md — Skillplexity

Concise operating manual for AI coding agents working in `tonyyong/skillplexity`.

## Essential Commands

```bash
npm install
npm run build             # Compile TypeScript server & core modules to dist/ (tsconfig.build.json)
npm run dev               # Start API + SPA on http://localhost:3000 (auto-uses data/demo/skills-demo.db)
npm run start             # Production HTTP server entrypoint
npm run typecheck         # TypeScript strict check (must be 0 errors)
npm run lint              # ESLint --max-warnings 0 (must be 0 warnings)
npm test                  # Unit + regression + live server smoke tests (zero API keys required)
npm run test:unit         # Unit test suite only
npm run test:regression   # Regression test suite only
npm run test:deployment   # Deployment smoke test suite only
npm run audit             # npm audit --audit-level=moderate (must be 0 vulnerabilities)
npm run crawl             # Run crawl + metadata + package staging pipeline
npm run refresh           # Incremental Clean-Slate v4 crawl -> Single-Pass 1 MB extract -> embed -> lineage -> report
npm run download-db       # Download latest published public metadata-only SQLite snapshot
npm run audit-db          # Full-corpus SQLite integrity invariant gate (v4-clean; zero API keys)
npm run bench:search      # Search quality & latency benchmark runner (--db, --queries, --mode=fts|hybrid, --split, --limit, --json)
npm run canary-links      # Live upstream reachability & soft-404 canary probe (7 platforms)
npm run verify-interfaces # Periodic SSRF-safe interface reachability re-verification & check logs
npm run test:corpus       # Stratified REST + MCP + CLI verification matrix against target DB
npm run test:e2e          # Headless Chrome E2E browser audit (desktop + mobile, EN + ZH)
npm run export-public-db  # Export metadata-only public SQLite snapshot (v4-clean; strips raw SKILL.md)
npm run sync-interfaces   # Recompute SQLite interfaces + dependency rollup (optional --config <json|jsonl>, --relink-ids, --embed)
npm run takedown -- --id <objectId-or-url> --reason <reason>
```

## Tech Stack & Versions

- **Runtime**: Node.js 24+ (built-in `node:sqlite` + native `fetch`; never install `better-sqlite3`).
- **Production Dependencies**: Strictly minimal (`hono`, `fflate`, `tsx`, `@modelcontextprotocol/sdk`).
- **AI APIs**: Online skill search uses `gemini-embedding-2` (`v1beta`) + `gemini-decision-2` (`v1beta/decisions`) with checksum-verified sequential cold-start snapshot warmup (`<dbPath>.warmup.bin`, `src/core/search-warmup.ts`, matched via `meta.search_warmup_stamp`, rebuilt by `daily-refresh.ts`, `sync-interfaces.ts`, and `repair-sources.ts` after mutations, plus non-blocking startup `preTouchObjectsFts` page-cache warmup in `src/server/index.ts` and parallel cold-start `precomputedQueryVec` embedding with automatic fallback to `idx_v4_versions_search_lean` covering index + Stage-2 lazy hydration of `expected_input`/`capabilities`/`limitations`/`skill_md`), compatibility-checked duplicate folding, and intent-aware service + skill-family diversity; online data-interface discovery (`searchInterfacesHybrid` / `search_interfaces`) uses embedding-first adaptive `gemini-embedding-2` 768-dim Int8 semantic retrieval (`interfaces.embedding`) plus exact/word-boundary entity match (zero Decision API calls, automatic value-only lexical fallback offline); offline Clean-Slate v4 (`daily-refresh.ts`, `v4-singlepass@2.7`, `access-scanner@5.10`) loads the canonical SQLite `interfaces` table (890 source-verified financial data interfaces with 4 hardcoded consistency invariants, distributed via `skills-public-index.db.gz`), incrementally embeds new/changed interfaces via `gemini-embedding-2`, performs deterministic candidate interface recall, runs bounded pre-strip archive security inspection across all bound archives with monotonic `suspicious > uninspected > clean` escalation, trusted upstream version timestamp reconciliation (`resolveTrustedVersionPublishedAt`), structural mirror provenance demotion (`STRUCTURAL_MIRROR_PATH_RE` + `hasForeignAuthorDunderSegment`), zero-LLM versioned static fact reconciliation (`reconcileV4StaticFacts`), deeper private `objects_fts` indexing (`24,000` chars + `data_providers`), and Single-Pass 1 MB extraction (`glm-5.3-flash` Low via `OFFLINE_LLM_API_KEY`, or `--provider gemini` / `code 1301` fallback `gemini-3.5-flash-lite` via `v1/interactions`, `store: false`) with deterministic bidirectional interface dependency rollup (`applyInterfaceDependencyRollup`) + `gemini-embedding-2`, tracking publicly visible counts (`suspicious` and `stub_or_mock` hard-hidden) consistently across `/health`, `/stats`, and `update_reports` (plus SSRF-safe daily unmatched interface auto-discovery via `src/core/interface-discovery.ts`, post-reconciliation `update_reports.interfaces.delta`, and `[daily-v4] Interfaces delta:` stdout summaries). Never introduce deprecated `gemini-2.5-*` / `2.0-*` / `1.5-*` or legacy AI SDKs (`ai`, `@ai-sdk/*`).
- **Frontend**: Dependency-free vanilla SPA in `web/` (`index.html`, `app.js`, `style.css`).

## Repository Map

- `src/server/` — Hono HTTP entrypoint (`index.ts`), REST routes & downstream compatibility contracts (`api.ts`), Remote MCP server (`mcp.ts`), upstream install resolver (`install.ts`), rate limiter (`rate-limit.ts`), structured telemetry (`telemetry.ts`), optional storage adapter (`package-storage.ts`).
- `src/core/` — SQLite v4-clean lean browse/facets/FTS queries (`db.ts`), verified financial data-interface catalog, hardcoded invariants, multilingual discovery & bidirectional dependency rollup (`interface-catalog.ts`), SSRF-safe unmatched interface auto-discovery (`interface-discovery.ts`), periodic interface reachability re-verifier & hysteresis state machine (`interface-verifier.ts`), Clean-Slate v4 schema, deterministic language detection & real-time card projection (`schema-v4.ts`), markdown distiller & query-anchored KWIC evidence extractor (`markdown-distill.ts`), Single-Pass 1 MB package packer & LLM extractor (`single-pass-extractor.ts`), package text extraction (`package-extract.ts`), dotenv loader (`env.ts`), 2-stage hybrid Vector+FTS5 RRF search with protected first-window slots & Stage-2 batch hydration/KWIC grounding (`search-engine.ts`), Gemini client (`gemini-client.ts`), cross-platform version resolver (`version-resolver.ts`), `skill-card@1` static scanner, companion-file inventory/coverage classifier & Mini Skill Card renderer (`skill-card.ts`).
- `src/pipeline/` — Daily incremental v4 refresh (`daily-refresh.ts`), crawl orchestrator (`daily-crawl.ts`), DB downloader (`download-db.ts`), public metadata exporter (`export-public-db.ts`), zero-LLM interface catalog cascade sync (`sync-interfaces.ts`), periodic interface reachability re-verifier (`verify-interfaces.ts`), source repair (`repair-sources.ts`), search quality benchmark (`bench-search.ts`), 4-layer QA gates (`audit-db.ts`, `canary-links.ts`, `verify-corpus.ts`, `e2e-browser.ts`), v4 takedown CLI (`takedown.ts`).
- `src/crawlers/`, `src/identity/`, `src/parser/` — 6 active daily upstream crawlers (7 indexed platforms incl. historical SkillsMP; Markdown-only entry gate), package backfill, and fingerprinting.
- `config/` — Audit threshold configuration (`audit.json`).
- `web/` — Investor Skill Library (with persistent browse-mode sort `downloads` / `recent`), Investor Data Interfaces (`#/interfaces`, `#/interfaces?id=<id>`), Detail, MCP-first Connect & Install (`#/connect`), Daily Refresh Report SPA, plus SEO/discovery assets (`robots.txt`, `sitemap.xml`, `llms.txt`, `og-image.png`).
- `tests/` — `unit/`, `regression/`, `deployment/`.
- `docs/` — Single source of truth for data schema (`data-schema.md`), AI models & static scanner I/O (`ai-pipeline-and-models.md`), architecture, pipeline, API, and deployment documentation.

## Boundaries

### Always
- Work on a feature branch or worktree and merge via Pull Request (`Squash and Merge`).
- Write 100% pure English in all code, tests, and config files (`README.zh-CN.md` and `web/i18n/*.json` are the only localized files).
- Keep all production source, test, web, and config files strictly free of code comments; put architectural explanations in `docs/`.
- Run `npm run typecheck`, `npm run lint`, `npm test`, and an independent code review before finishing any task.
- Before fixing any upstream API, URL, schema, or data bug, grep the entire repo (`src/`, `web/`, `packages/`) for every call site and writer of that pattern; never ship a one-off DB repair or single-endpoint patch without also fixing the crawlers, backfill, metadata refresh, and daily refresh paths, and add a regression invariant in `tests/unit/docs-and-invariants.test.ts` when applicable.
- Update `README.md`, `README.zh-CN.md`, `docs/`, and `AGENTS.md` in the same PR whenever routes, CLI flags, UI workflows, env vars, scripts, schema, or pipeline behavior change, and verify both call-site completeness and docs parity during code review.
- Keep `data/demo/skills-demo.db` self-contained and synthetic so CI and external PRs run with zero API keys and zero third-party copyright risk.
- Use `accessTier` / `--access-tier` ("Access tier") in all public APIs, MCP schemas, `skill-card@1`, CLI flags, UI, and documentation (never expose `pricing` or `accessPricing` publicly — Skillplexity is free and `accessTier` describes only third-party API/credential requirements).

### Ask First Before
- Adding or upgrading runtime npm dependencies in `package.json`.
- Modifying SQLite schema tables/columns or downstream compatibility endpoints (`/browse`, `/browse/facets`, `/skills/:id`, `/skills/:id/access`).
- Editing `LICENSE`, `NOTICE.md`, `DATA_POLICY.md`, or `data/opt-out-sources.json`.
- Running production data purges or takedowns against `data/corpus/skills-v3.db`.

### Never
- Never push directly to `main`.
- Never commit `.env`, API keys, `data/corpus/`, raw third-party `SKILL.md` archives, personal filesystem paths, GCP project IDs, or personal Cloud Run deployment scripts.
- Never add code comments or non-English prose in `src/`, `web/` (outside `web/i18n/*.json`), `tests/`, `packages/`, or `config/`.
- Never expose third-party package downloads publicly.
