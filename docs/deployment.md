# Deployment & Operations Guide

---

## 1. Local Quickstart (Zero API Keys Required)

Skillplexity ships with a compact demo corpus (`data/demo/skills-demo.db`, `< 500 KB`) so you can run the UI, REST API, `/mcp` endpoint, and test suite immediately after cloning.

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

Open `http://localhost:3000/`. Browse, all 7 facet filters, detail inspection, offline SQLite FTS5 search, `/api/objects/:objectId/install`, and `POST /mcp` work out of the box with zero secrets.

To enable full 2-stage hybrid semantic search (768d embeddings + `gemini-decision-2` precision gate):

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
# (includes taxonomy, AI summaries, 768d embeddings, and upstream source URLs; strips raw third-party SKILL.md bodies)
npm run download-db

# Option B: Build your own full local corpus directly from upstream sources
npm run refresh
```

Override the database location at runtime with `SKILLS_DB_PATH=/path/to/skills-v3.db`.

---

## 3. Docker Build & Local Container Smoke Test

The repository root `Dockerfile` uses `node:24-bookworm-slim` (for built-in `node:sqlite`, zero C++ build toolchain required) and defaults `ENABLE_FILE_INSPECTION=false` so public containers never stream or unzip third-party companion files from storage (while still previewing the primary skill document and directory structure from SQLite).

> Before building a container image with a locally updated `data/corpus/skills-v3.db`, ensure the SQLite database is checkpointed out of WAL mode (`PRAGMA journal_mode = DELETE; VACUUM;`) so it can be opened read-only inside immutable container layers.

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
curl -fsS http://localhost:8080/health
```

---

## 4. Google Cloud Run & Canonical Domain Setup

### Deploy Service
```bash
gcloud run deploy skillplexity \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --memory 1Gi \
  --min-instances 0
```

> Always prefer `--update-env-vars` over `--set-env-vars` when updating runtime environment variables (such as `GEMINI_API_KEY` or `GITHUB_TOKEN`) so existing secrets are preserved across deploys.

### Canonical Apex Origin (`https://skillplexity.com`)
* Map the apex domain `skillplexity.com` directly to Cloud Run (using DNS-only `A`/`AAAA` records until Google's managed TLS certificate provisions cleanly).
* Configure Cloudflare Single Redirect for `www.skillplexity.com` -> `https://skillplexity.com` with status **`308`** and **Preserve query string** enabled so API and MCP `POST /mcp` calls never hit body-dropping `301`/`302` redirects.
* Because Cloud Run scales stateless container instances horizontally, the in-process rate limiter (`src/server/rate-limit.ts`) enforces per-instance quotas; complement it with Cloudflare edge rate rules on `/api/*` and `/mcp`.

### Optional Companion File Storage
* By default (`ENABLE_FILE_INSPECTION=false`), the service previews only each skill's primary entry document and directory structure from SQLite with zero object-storage reads.
* To enable on-demand companion file inspection in the web UI and `/skills/:id/file`, configure `SKILL_PACKAGES_BUCKET=<YOUR_BUCKET>` (with `roles/storage.objectViewer`) and set `ENABLE_FILE_INSPECTION=true`.

### Structured Access & Usage Telemetry (Cloud Logging)
* Every search, browse, skill view, install resolution, MCP tool call, CLI request, and SPA beacon (`POST /api/events`) emits a single-line structured JSON record (`logType: "skillplexity_event"`, `severity: "INFO"`) to `stdout` — automatically indexed by Google Cloud Run into Cloud Logging `jsonPayload.*` with zero external database.
* Filter all access telemetry in Cloud Logging with `jsonPayload.logType="skillplexity_event"` (and optionally by `jsonPayload.channel`, `jsonPayload.event`, `jsonPayload.zeroResults`, or `jsonPayload.objectId`).
* Search queries (`q`) are sanitized (control characters stripped) and truncated to 200 characters for zero-result and demand diagnostics; raw IP addresses (including IP-literal referers), cookies, and authorization headers are never logged, and `/health` probes and static asset requests are excluded.
* Set `TELEMETRY_LOG_PATH=/path/to/events.jsonl` on self-hosted non-Cloud-Run deployments to mirror events into a local JSONL file, or set `TELEMETRY_ENABLED=false` to disable structured telemetry.

---

## 5. Automated Daily Refresh on macOS (`launchd`)

A ready-to-edit template lives at `deploy/com.skillplexity.daily-refresh.plist.example`.

1. Copy and fill in your local path and user home directory:
   ```bash
   cp deploy/com.skillplexity.daily-refresh.plist.example \
      ~/Library/LaunchAgents/com.skillplexity.daily-refresh.plist
   ```
2. Load the agent (runs daily at 03:17 local time and catches up after sleep):
   ```bash
   launchctl load ~/Library/LaunchAgents/com.skillplexity.daily-refresh.plist
   ```
3. Trigger a manual test run or check logs:
   ```bash
   launchctl start com.skillplexity.daily-refresh
   tail -f data/runtime/launchd.out.log data/runtime/launchd.err.log
   ```

---

## 6. Environment Variables Reference

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `GEMINI_API_KEY` | For hybrid search & pipeline | *(unset)* | Enables `gemini-decision-2`, `gemini-embedding-2`, and `gemini-3.5-flash-lite`. |
| `GITHUB_TOKEN` | For GitHub crawl & live GitHub verification | *(unset)* | Required by crawlers and improves GitHub API rate limits for `/api/objects/:objectId/install`. |
| `SKILLS_DB_PATH` | No | `data/corpus/skills-v3.db` (fallback: `data/demo/skills-demo.db`) | Path to the SQLite corpus file. |
| `SKILL_PACKAGES_DIR` | No | `data/corpus/packages` | Optional local directory containing stored package artifacts for self-hosted deployments. |
| `SKILL_PACKAGES_BUCKET` | No | *(unset)* | Optional GCS bucket name for on-demand companion file inspection. |
| `GCS_ACCESS_TOKEN` | No | *(GCE metadata)* | Optional explicit OAuth token for GCS outside Cloud Run. |
| `ENABLE_FILE_INSPECTION` | No | `false` | Set to `true` to allow on-demand inspection of non-primary companion files via `/skills/:id/file` (primary skill document and directory inventory are always served from SQLite). |
| `MCP_ALLOWED_ORIGINS` | No | *(unset)* | Comma-separated extra allowed `Origin` values for `/mcp` Streamable HTTP requests (defaults include `https://skillplexity.com` and `localhost`). |
| `SKILLPLEXITY_API_BASE` | No | `https://skillplexity.com` | Optional API origin override used by the `skillplexity` CLI (`packages/cli`). |
| `TELEMETRY_ENABLED` | No | `true` | Emit structured single-line JSON access/usage events (`logType: "skillplexity_event"`) to `stdout` (Cloud Logging native). Set to `false` to disable. |
| `TELEMETRY_LOG_PATH` | No | *(unset)* | Optional local JSONL file path to mirror structured telemetry events on self-hosted deployments. |
| `OFFLINE_LLM_PROVIDER` | No | Auto-detect (`glm` if key set, else `gemini`) | Offline Single-Pass v4 provider (`glm` or `gemini`) used by `daily-refresh.ts`, `process-v4.ts`, and `migrate-v4.ts`. |
| `OFFLINE_LLM_API_KEY` | For `--provider glm` offline v4 | *(unset)* | API key for the Anthropic-compatible offline Single-Pass endpoint (never falls back to bare `ANTHROPIC_API_KEY` on BigModel). |
| `OFFLINE_LLM_BASE_URL` | No | `https://open.bigmodel.cn/api/anthropic` | Optional base URL override for the offline Single-Pass Anthropic-compatible endpoint. |
| `OFFLINE_LLM_MODEL` | No | `glm-5.3-flash` / `gemini-3.5-flash-lite` | Optional model override for offline Single-Pass extraction in `daily-refresh.ts` / `process-v4.ts`. |
| `ANTHROPIC_BASE_URL` | For paired `glm` fallback | *(unset)* | Base URL for paired `daily-refresh.ts` / `process-v4.ts --provider glm` (must be paired with `ANTHROPIC_AUTH_TOKEN`). |
| `ANTHROPIC_AUTH_TOKEN` | For paired `glm` fallback | *(unset)* | Token paired with `ANTHROPIC_BASE_URL` for offline `daily-refresh.ts` / `process-v4.ts --provider glm`. |
| `CHROME_PATH` | No | Auto-detected | Optional Chrome/Chromium binary path override for `npm run test:e2e`. |
| `SKILLS_DB_RELEASE_URL` | No | Latest GitHub Release `data-latest` | Optional URL override for `npm run download-db`. |
| `PORT` | No | `3000` (`8080` in Docker) | HTTP listen port. |
