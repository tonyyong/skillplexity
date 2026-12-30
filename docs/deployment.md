# Deployment & Operations Guide

---

## 1. Local Quickstart (Zero API Keys Required)

Skillplexity ships with a compact synthetic demo corpus (`data/demo/skills-demo.db`, `< 500 KB`) so you can run the UI, REST API, `/mcp` endpoint, and test suite immediately after cloning.

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

Open `http://localhost:3000/`. Browse, all 7 facet filters, Investor Data Interfaces (`#/interfaces`, `GET /api/interfaces`), detail inspection, offline SQLite FTS5 & lexical interface search, `/api/objects/:objectId/install`, `POST /mcp` (`search_skills`, `inspect_skills`, `search_interfaces`), and machine-readable `/llms.txt` + `/sitemap.xml` work out of the box with zero secrets.

To enable full 2-stage hybrid semantic skill search (768d embeddings + `gemini-decision-2` precision gate) and hybrid semantic data-interface search (rules + `gemini-embedding-2` cosine similarity):

```bash
cp .env.example .env
# Add GEMINI_API_KEY=... to .env
npm run dev
```

---

## 2. Corpus Database Setup

To respect third-party authorship and keep Git clones small, Skillplexity distributes SQLite snapshots outside Git:

```bash
# Option A: Download the latest published metadata-only index snapshot from GitHub Releases
# (includes 10,000+ skill taxonomy/summaries/768d embeddings + 880+ verified financial data interfaces & 768d embeddings; strips raw third-party SKILL.md bodies)
npm run download-db

# Option B: Build your own full local corpus directly from upstream sources
npm run refresh

# Recompute SQLite interfaces + bidirectional skill dependency rollup (optional --config <json|jsonl>, --embed)
npm run sync-interfaces -- --db=data/corpus/skills-v3.db
```

Override the database location at runtime with `SKILLS_DB_PATH=/path/to/skills-v3.db`.

---

## 3. Docker Build & Self-Hosting

The repository root `Dockerfile` uses a multi-stage `node:24-bookworm-slim` build (built-in `node:sqlite`, zero C++ build toolchain required) that precompiles `src/` into `dist/` via `npm run build` (`tsconfig.build.json`) and launches `node dist/server/index.js` directly with zero runtime TypeScript transpilation overhead. The server binds immediately with lazy single-flight hybrid search warm-up on the first admitted search request, and defaults `ENABLE_FILE_INSPECTION=false` so public containers never stream or unzip third-party companion files from storage (while still previewing the primary skill document and directory structure from SQLite).

> Before building a container image with a locally updated `data/corpus/skills-v3.db`, ensure the SQLite database is checkpointed out of WAL mode (`PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;`) so it can be opened read-only inside immutable container layers.

```bash
docker build -t skillplexity:local .
docker run --rm -p 8080:8080 skillplexity:local
```

Verify readiness and run pre-deploy integrity gates:

```bash
npm run audit-db -- --db=data/corpus/skills-v3.db
npm run test:corpus -- --db=data/corpus/skills-v3.db
npm run test:e2e -- --db=data/corpus/skills-v3.db
npm run canary-links -- --db=data/corpus/skills-v3.db
npm run verify-interfaces -- --db=data/corpus/skills-v3.db --stale-days=6 --dry-run
curl -fsS http://localhost:8080/health
```

---

## 4. Stateless Container & Reverse-Proxy Best Practices

Skillplexity runs as a stateless HTTP server on any container host behind a TLS-terminating reverse proxy:

* **Canonical HTTPS Origin**: Serve the web UI, REST API (`/api/objects/*`), compatibility endpoints, and remote MCP (`/mcp`) from one canonical HTTPS origin. If redirecting an alternate hostname (such as `www.`), use HTTP **`308`** preserving method and query string so `POST /mcp` requests never hit body-dropping `301`/`302` redirects.
* **Rate Limiting**: `src/server/rate-limit.ts` enforces in-process sliding-window quotas per container instance. When scaling horizontally across multiple instances, add edge or reverse-proxy rate limiting on `/api/*` and `/mcp`.
* **Optional Companion File Storage**: By default (`ENABLE_FILE_INSPECTION=false`), the server previews only each skill's primary entry document and directory tree from SQLite with zero storage reads. To enable on-demand companion file inspection via `/skills/:id/file`, set `ENABLE_FILE_INSPECTION=true` and provide either `SKILL_PACKAGES_DIR` or `SKILL_PACKAGES_BUCKET` (with optional `GCS_ACCESS_TOKEN`).
* **Structured Access Telemetry**: Search, browse, skill view, install resolution, MCP tool call, CLI request, and SPA beacon (`POST /api/events`) events emit as best-effort single-line JSON (`logType: "skillplexity_event"`, `severity: "INFO"`) to `stdout` with zero external database, including `requestId`, redacted `userAgent`, strictly validated optional `X-Skillplexity-Trace` correlation tag, MCP `clientInfo`/`mcpSessionHash`/`mcpProtocolVersion`, search trace diagnostics (`searchEngine`, `cacheHit`, `queryLang`, `poolSize`, `stage1Ms`, optional `stage1EmbedMs`/`stage1FtsMs`, `stage2Ms`, `decisionCalls`, `decisionInputTokens`, optional cold-start `warmupMs`/`warmupDbMs`/`warmupMapMs`/`warmupEngineMs`/`warmupSource`, `fallbackReason`, `ftsEmptyTokens`), and bounded response payloads (`<= 180 KB` per log line, `responseTruncated: true` when response fields are trimmed; request queries `q` are capped independently at 300 characters). Sensitive HTTP headers (`Authorization`, `Cookie`, raw client IP, raw `Mcp-Session-Id`) are omitted or SHA-256 hashed, IP-literal referers and trace tags are dropped, and free-text fields (`userAgent`, queries, URLs, commands, and response payloads) undergo best-effort secret/IP redaction; `/health` probes and static assets are excluded. Under saturation, lines are dropped when the `stdout` writable buffer (`4 MB`) or optional `TELEMETRY_LOG_PATH` pending queue is full. Set `TELEMETRY_LOG_PATH` to mirror events to a local JSONL file, or `TELEMETRY_ENABLED=false` to disable telemetry.

---

## 5. Scheduling Periodic Refreshes

Run `npm run refresh` on your preferred scheduler (`cron`, `systemd` timer, or CI runner) against a persistent writable data directory, then run `npm run audit-db` and rebuild/restart your container with the checkpointed SQLite snapshot.

```cron
0 3 * * * cd /path/to/skillplexity && npm run refresh >> data/runtime/refresh.log 2>&1
```

---

## 6. Environment Variables Reference

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `GEMINI_API_KEY` | For hybrid search & fallback extraction | *(unset)* | Enables `gemini-decision-2`, `gemini-embedding-2`, and `gemini-3.5-flash-lite`. |
| `GITHUB_TOKEN` | For GitHub crawl & live GitHub verification | *(unset)* | Required by crawlers and raises GitHub API rate limits for `/api/objects/:objectId/install`. |
| `SKILLS_DB_PATH` | No | `data/corpus/skills-v3.db` (fallback: `data/demo/skills-demo.db`) | Path to the SQLite corpus file. |
| `CRAWL_STAGING_DB_PATH` | No | `data/corpus/crawl-staging.db` | Optional override for the crawler staging SQLite database. |
| `SKILL_PACKAGES_DIR` | No | `data/corpus/packages` | Optional local directory containing stored package artifacts for self-hosted deployments. |
| `SKILL_PACKAGES_BUCKET` | No | *(unset)* | Optional remote object-storage bucket name for on-demand companion file inspection. |
| `GCS_ACCESS_TOKEN` | No | *(metadata token)* | Optional explicit OAuth bearer token when using remote object storage without ambient metadata credentials. |
| `ENABLE_FILE_INSPECTION` | No | `false` | Set to `true` to allow on-demand inspection of non-primary companion files via `/skills/:id/file` (primary skill document and directory inventory are always served from SQLite). |
| `MCP_ALLOWED_ORIGINS` | No | *(unset)* | Comma-separated extra allowed `Origin` values for `/mcp` Streamable HTTP requests (defaults include `https://skillplexity.com` and loopback hosts). |
| `SKILLPLEXITY_API_BASE` | No | `https://skillplexity.com` | Optional API origin override used by the `skillplexity` CLI (`packages/cli`). |
| `TELEMETRY_ENABLED` | No | `true` | Emit structured single-line JSON access/usage events (`logType: "skillplexity_event"`) to `stdout`. Set to `false` to disable. |
| `TELEMETRY_LOG_PATH` | No | *(unset)* | Optional local JSONL file path to mirror structured telemetry events on self-hosted deployments. |
| `OFFLINE_LLM_PROVIDER` | No | Auto-detect (`glm` if key set, else `gemini`) | Offline Single-Pass v4 provider (`glm` or `gemini`) used by `daily-refresh.ts`. |
| `OFFLINE_LLM_API_KEY` | For `--provider glm` offline v4 | *(unset)* | API key for the Anthropic-compatible offline Single-Pass endpoint. |
| `OFFLINE_LLM_BASE_URL` | No | `https://open.bigmodel.cn/api/anthropic` | Optional base URL override for the offline Single-Pass Anthropic-compatible endpoint. |
| `OFFLINE_LLM_MODEL` | No | `glm-5.3-flash` / `gemini-3.5-flash-lite` | Optional model override for offline Single-Pass extraction in `daily-refresh.ts`. |
| `SKILLPLEXITY_ENV_FILE` | No | `.env` | Optional path override for the local dotenv file loaded by server and pipeline scripts (not used by the standalone `packages/cli` binary). |
| `CHROME_PATH` | No | Auto-detected | Optional Chrome/Chromium binary path override for `npm run test:e2e`. |
| `SKILLS_DB_RELEASE_URL` | No | Latest GitHub Release `data-latest` | Optional URL override for `npm run download-db`. |
| `PORT` | No | `3000` (`8080` in Docker) | HTTP listen port. |
