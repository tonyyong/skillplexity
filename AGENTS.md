# AGENTS.md — Skillplexity

Concise operating manual for AI coding agents working in `tonyyong/skillplexity`.

## Essential Commands

```bash
npm install
npm run dev               # Start API + SPA on http://localhost:3000 (auto-uses data/demo/skills-demo.db)
npm run typecheck         # TypeScript strict check (must be 0 errors)
npm run lint              # ESLint --max-warnings 0 (must be 0 warnings)
npm test                  # Unit + regression + live server smoke tests (zero API keys required)
npm run audit             # npm audit --audit-level=moderate (must be 0 vulnerabilities)
npm run refresh           # Incremental crawl -> resolve -> classify -> index -> report
npm run audit-db          # Full-corpus SQLite integrity invariant gate (zero API keys)
npm run canary-links      # Live upstream reachability & soft-404 canary probe
npm run test:corpus       # Stratified REST + MCP + CLI verification matrix against target DB
npm run test:e2e          # Headless Chrome E2E browser audit (desktop + mobile, EN + ZH)
npm run export-public-db  # Export metadata-only public SQLite snapshot (strips raw SKILL.md, keeps skill_card_json)
npm run backfill-cards    # Resumable offline skill-card@1 backfill / deterministic --reconcile-only recompilation (--object-ids-file for targeted sets)
npm run takedown -- --id <objectId-or-url> --reason <reason>
```

## Tech Stack & Versions

- **Runtime**: Node.js 24+ (built-in `node:sqlite` + native `fetch`; never install `better-sqlite3`).
- **Production Dependencies**: Strictly minimal (`hono`, `fflate`, `tsx`, `@modelcontextprotocol/sdk`).
- **Gemini APIs**: `gemini-decision-2` (`v1beta/decisions`), `gemini-embedding-2` (`v1beta`), `gemini-3.5-flash-lite` (`v1/interactions`, `store: false`). Never introduce deprecated `gemini-2.5-*` / `2.0-*` / `1.5-*` or legacy AI SDKs (`ai`, `@ai-sdk/*`).
- **Frontend**: Dependency-free vanilla SPA in `web/` (`index.html`, `app.js`, `style.css`).

## Repository Map

- `src/server/` — Hono HTTP entrypoint (`index.ts`), REST routes & downstream compatibility contracts (`api.ts`), Remote MCP server (`mcp.ts`), structured telemetry (`telemetry.ts`), optional storage adapter (`package-storage.ts`).
- `src/core/` — SQLite schema & queries (`db.ts`), Clean-Slate v4 schema & real-time card projection (`schema-v4.ts`), 2-stage hybrid search (`search-engine.ts`), Gemini client (`gemini-client.ts`), v3.5 taxonomy & masked 4-tier access model (`decision-questions.ts`), cross-platform version resolver (`version-resolver.ts`), `skill-card@1` static/hybrid extractor & Mini Skill Card renderer (`skill-card.ts`).
- `src/pipeline/` — Daily refresh (`daily-refresh.ts`), Clean-Slate v4 3-engine processor (`process-v4.ts`), crawl orchestrator (`daily-crawl.ts`), DB downloader (`download-db.ts`), public metadata exporter (`export-public-db.ts`), resumable card backfill (`backfill-cards.ts`), takedown CLI (`takedown.ts`).
- `src/crawlers/`, `src/access/`, `src/identity/`, `src/parser/` — 7 active upstream crawlers, static access scanner (`skill-access@1`), fingerprinting.
- `web/` — Skill Library, Detail, and Daily Refresh Report SPA.
- `tests/` — `unit/`, `regression/`, `deployment/`.
- `docs/` — Single source of truth for data schema (`data-schema.md`), AI models & static scanner I/O (`ai-pipeline-and-models.md`), architecture, pipeline, API, and deployment documentation.

## Boundaries

### Always
- Work on a feature branch or worktree and merge via Pull Request (`Squash and Merge`).
- Write 100% pure English in all code, tests, and config files (`README.zh-CN.md` and `web/i18n/*.json` are the only localized files).
- Keep all production source, test, web, and config files strictly free of code comments; put architectural explanations in `docs/`.
- Run `npm run typecheck`, `npm run lint`, `npm test`, and an independent code review before finishing any task.
- Before fixing any upstream API, URL, schema, or data bug, grep the entire repo (`src/`, `web/`, `packages/`, `deploy/`) for every call site and writer of that pattern; never ship a one-off DB repair or single-endpoint patch without also fixing the crawlers, backfill, metadata refresh, and daily refresh paths, and add a regression invariant in `tests/unit/docs-and-invariants.test.ts` when applicable.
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
- Never add code comments or non-English prose in `src/`, `web/` (outside `web/i18n/*.json`), `tests/`, or `config/`.
- Never expose third-party package downloads publicly.
