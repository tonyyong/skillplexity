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

To enable full 2-stage hybrid semantic search (768d embeddings + `gemini-decision-1` precision gate):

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

The repository root `Dockerfile` uses `node:24-bookworm-slim` (for built-in `node:sqlite`, zero C++ build toolchain required) and sets `ENABLE_PACKAGE_DOWNLOAD=false` and `ENABLE_FILE_INSPECTION=false` by default so public containers never stream or unzip third-party companion files or ZIP archives from storage (while still previewing the primary skill document and directory structure from SQLite).

> Before building a container image with a locally updated `data/corpus/skills-v3.db`, ensure the SQLite database is checkpointed out of WAL mode (`PRAGMA journal_mode = DELETE; VACUUM;`) so it can be opened read-only inside immutable container layers.

```bash
docker build -t skillplexity:local .
docker run --rm -p 8080:8080 skillplexity:local
```

Verify readiness and public file denial:

```bash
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

> Always prefer `--update-env-vars` over `--set-env-vars` when updating runtime environment variables (such as `GEMINI_API_KEY`, `GITHUB_TOKEN`, or `PACKAGE_DOWNLOAD_TOKEN`) so existing secrets are preserved across deploys.

### Canonical Apex Origin (`https://skillplexity.com`)
* Map the apex domain `skillplexity.com` directly to Cloud Run (using DNS-only `A`/`AAAA` records until Google's managed TLS certificate provisions cleanly).
* Configure Cloudflare Single Redirect for `www.skillplexity.com` -> `https://skillplexity.com` with status **`308`** and **Preserve query string** enabled so API and MCP `POST /mcp` calls never hit body-dropping `301`/`302` redirects.
* Because Cloud Run scales stateless container instances horizontally, the in-process rate limiter (`src/server/rate-limit.ts`) enforces per-instance quotas; complement it with Cloudflare edge rate rules on `/api/*` and `/mcp`.

### Optional Private Storage & Evaluation Access
* Keep `ENABLE_FILE_INSPECTION=false` and `ENABLE_PACKAGE_DOWNLOAD=false` on all public deployments.
* For private self-hosted deployments or internal `skill-eval` callers, configure `SKILL_PACKAGES_BUCKET=<YOUR_BUCKET>` (with `roles/storage.objectViewer`) and authenticate private requests with `Authorization: Bearer <PACKAGE_DOWNLOAD_TOKEN>`.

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
| `GEMINI_API_KEY` | For hybrid search & pipeline | *(unset)* | Enables `gemini-decision-1`, `gemini-embedding-2`, and `gemini-3.5-flash-lite`. |
| `GITHUB_TOKEN` | For GitHub crawl & live GitHub verification | *(unset)* | Required by crawlers and improves GitHub API rate limits for `/api/objects/:objectId/install`. |
| `SKILLS_DB_PATH` | No | `data/corpus/skills-v3.db` (fallback: `data/demo/skills-demo.db`) | Path to the SQLite corpus file. |
| `SKILL_PACKAGES_BUCKET` | No | *(unset)* | Optional GCS bucket name for private self-hosted deployments. |
| `GCS_ACCESS_TOKEN` | No | *(GCE metadata)* | Optional explicit OAuth token for GCS outside Cloud Run. |
| `ENABLE_FILE_INSPECTION` | No | `false` | Set to `true` only on private deployments to allow public on-demand unzipping and inspection of non-primary companion files via `/skills/:id/file` (primary skill document and directory inventory are served from SQLite). |
| `ENABLE_PACKAGE_DOWNLOAD` | No | `false` | Set to `true` only on private deployments to allow public `package.zip` downloads. |
| `PACKAGE_DOWNLOAD_TOKEN` | No | *(unset)* | Shared Bearer token permitting authenticated internal callers (e.g., `skill-eval`) to access `/skills/:id/file` and `package.zip` on public deployments. |
| `MCP_ALLOWED_ORIGINS` | No | *(unset)* | Comma-separated extra allowed `Origin` values for `/mcp` Streamable HTTP requests (defaults include `https://skillplexity.com` and `localhost`). |
| `PORT` | No | `3000` (`8080` in Docker) | HTTP listen port. |
