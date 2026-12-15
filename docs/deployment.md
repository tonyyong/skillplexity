# Deployment & Operations Guide

---

## 1. Local Quickstart (Zero API Keys Required)

Skillplexity ships with a compact demo corpus (`data/demo/skills-demo.db`, `< 500 KB`) so you can run the UI, API, and test suite immediately after cloning.

```bash
git clone https://github.com/tonyyong/skillplexity.git
cd skillplexity
npm install
npm run dev
```

Open `http://localhost:3000/`. Browse, all 7 facet filters, detail inspection, and offline SQLite FTS5 search work out of the box with zero secrets.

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

The repository root `Dockerfile` uses `node:24-bookworm-slim` (for built-in `node:sqlite`, zero C++ build toolchain required) and packages only the compiled runtime deps (`hono`, `fflate`, `tsx`), `src/`, `web/`, and the SQLite database.

> Before building a container image with a locally updated `data/corpus/skills-v3.db`, ensure the SQLite database is checkpointed out of WAL mode (`PRAGMA journal_mode = DELETE; VACUUM;`) so it can be opened read-only inside immutable container layers.

```bash
docker build -t skillplexity:local .
docker run --rm -p 8080:8080 skillplexity:local
```

Verify readiness:

```bash
curl -fsS http://localhost:8080/health
```

---

## 4. Google Cloud Run Deployment

### Deploy Service
```bash
gcloud run deploy skillplexity \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --memory 1Gi \
  --min-instances 0
```

> Always prefer `--update-env-vars` over `--set-env-vars` when updating runtime environment variables (such as `GEMINI_API_KEY`) so existing secrets are preserved across deploys.

### Optional Self-Hosted Object Storage
Self-hosting operators who want optional GCS-backed file inspection can configure `SKILL_PACKAGES_BUCKET=<YOUR_BUCKET>` and grant the Cloud Run service account read-only `roles/storage.objectViewer` on that bucket.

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
| `GITHUB_TOKEN` | For GitHub crawl & metadata refresh | *(unset)* | Required by `crawl-investment` and `refresh-metadata` for GitHub API access. |
| `SKILLS_DB_PATH` | No | `data/corpus/skills-v3.db` (fallback: `data/demo/skills-demo.db`) | Path to the SQLite corpus file. |
| `SKILL_PACKAGES_BUCKET` | No | *(unset)* | Optional GCS bucket name for self-hosted deployments. |
| `GCS_ACCESS_TOKEN` | No | *(GCE metadata)* | Optional explicit OAuth token for GCS outside Cloud Run. |
| `PORT` | No | `3000` (`8080` in Docker) | HTTP listen port. |
