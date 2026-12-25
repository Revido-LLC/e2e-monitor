# e2e Monitor

Self-hosted synthetic end-to-end browser monitoring powered by [`e2e`](https://e2e.com) and real headless Chromium. Write checks in plain English or TypeScript, run them on a cron schedule or after every deploy, inspect screenshots and traces, and get alerted when a critical flow breaks.

<!-- TODO(Task 10): replace placeholder URL with the published Railway template URL -->
[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/template/TBD)

## What You Get

- **Single container + Postgres + Volume** — runs the web dashboard, REST API, cron scheduler, and Chromium runner in one Node.js service with a `/data` volume. No Redis or separate frontend build.
- **Plain-English AI checks or TypeScript scripts** — describe steps like *"Click Sign in"* and *"Verify the dashboard loads"*, or write deterministic `@e2e-dev/web` scripts with no API key required.
- **Replay cache (~0 tokens on steady runs)** — `e2e` caches resolved actions per check on `/data`, so scheduled runs replay without calling the LLM unless the UI changes.
- **Deploy webhooks & failure alerts** — trigger any check from GitHub Actions or Railway deploy webhooks, and receive alerts on Slack, Discord, or any custom webhook URL when checks fail or recover.

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string (wired automatically by the Railway template). |
| `ADMIN_PASSWORD` | Yes | — | Password used to sign in to the web UI and REST API. |
| `AI_GATEWAY_API_KEY` | No | — | Vercel AI Gateway key for plain-English AI checks (`e2e init` default). |
| `OPENROUTER_API_KEY` | No | — | OpenRouter API key for plain-English AI checks across any supported model. |
| `ANTHROPIC_API_KEY` | No | — | Anthropic API key for plain-English AI checks. |
| `OPENAI_API_KEY` | No | — | OpenAI API key for plain-English AI checks. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | No | — | Google Gemini API key for plain-English AI checks. |
| `XAI_API_KEY` | No | — | xAI Grok API key for plain-English AI checks. |
| `OPENAI_COMPATIBLE_BASE_URL` | No | — | Base URL for any OpenAI-compatible `/v1` endpoint (Ollama, vLLM, LiteLLM, Groq, DeepSeek, etc.). |
| `OPENAI_COMPATIBLE_API_KEY` | No | — | Optional API key sent to `OPENAI_COMPATIBLE_BASE_URL`. |
| `AI_PROVIDER` | No | `auto` | Provider selection: `auto`, `gateway`, `openrouter`, `anthropic`, `openai`, `google`, `xai`, or `openai-compatible`. Auto-detection priority: `AI_GATEWAY_API_KEY` → `OPENROUTER_API_KEY` → `ANTHROPIC_API_KEY` → `OPENAI_API_KEY` → `GOOGLE_GENERATIVE_AI_API_KEY` → `XAI_API_KEY` → `OPENAI_COMPATIBLE_BASE_URL`. |
| `AI_MODEL` | No | Provider default | Overrides the default model (`openai/gpt-6-luna-fast` for `gateway`/`openrouter`, `claude-haiku-5-5` for `anthropic`, `gpt-6-luna` for `openai`/`openai-compatible`, `gemini-3.8-flash` for `google`, `grok-4.7` for `xai`). |
| `DATA_DIR` | No | `/data` (Docker) / `./data` | Directory for per-check replay caches and run artifacts. Mount a Railway Volume at `/data`. |
| `PORT` | No | `3000` | HTTP listen port. |
| `RUN_TIMEOUT_MS` | No | `120000` | Hard timeout per check run in milliseconds before killing the browser process group. |
| `MAX_CONCURRENT_RUNS` | No | `2` | Maximum simultaneous Chromium runs to prevent out-of-memory crashes. |
| `MAX_RUNS_PER_CHECK` | No | `50` | Number of historical runs retained per check. |
| `APP_BASE_URL` | No | — | Public URL of your e2e Monitor instance (used to link directly to failing runs in alerts). |

> **No API key?** The app still boots and runs TypeScript **script-mode** checks. Add any supported key (`AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `XAI_API_KEY`, or `OPENAI_COMPATIBLE_BASE_URL`) in Railway Variables at any time to unlock plain-English **steps-mode** checks.

## Plain-English Check Example

Create a check in the dashboard (or via `POST /api/checks`) with:

- **Name:** `Checkout smoke test`
- **Target URL:** `https://app.example.com`
- **Schedule (cron):** `*/15 * * * *`
- **Mode:** `Steps (AI)`
- **Steps:**
  1. `act`: `Click "Pricing" in the top navigation`
  2. `assert`: `The Pro plan card is visible with a monthly price`
  3. `act`: `Click "Start free trial"`
  4. `assert`: `The sign-up form is visible`

### How the Replay Cache Works

Each check stores its `e2e` replay cache under `${DATA_DIR}/checks/<checkId>/.e2e`. On the first run, the LLM explores the page and resolves your plain-English steps into cached browser actions. Subsequent scheduled runs replay those cached actions directly against Chromium — costing **~0 LLM tokens** while everything stays green. If your UI changes, you can trigger a fresh run with **"Run without cache"** (or `{ "noCache": true }` via API/webhook) to re-record the cache.

## Triggering Checks on Deploy

Every check gets a unique `webhookToken` shown on its detail page. Trigger it without needing the admin password:

```bash
curl -X POST "https://your-monitor.up.railway.app/api/trigger/<webhookToken>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Pass `{"noCache": true}` in the JSON body to force a fresh uncached run after a UI deploy.

### GitHub Actions

```yaml
- name: Run post-deploy E2E check
  run: |
    curl -fsS -X POST "${{ secrets.E2E_MONITOR_URL }}/api/trigger/${{ secrets.E2E_CHECK_TOKEN }}" \
      -H "Content-Type: application/json" \
      -d '{}'
```

### Railway Deploy Webhook

In your target Railway service, go to **Settings → Webhooks** and add:

```text
https://your-monitor.up.railway.app/api/trigger/<webhookToken>
```

Railway will `POST` to the trigger URL on deploy events and e2e Monitor will immediately queue a run (`202 Accepted`).

## Updating

e2e Monitor publishes container images to `ghcr.io/revido-llc/e2e-monitor` on every push to `main` and on a weekly rebuild schedule:

- **Stay on the latest release:** Redeploy the service in Railway to pull the newest `ghcr.io/revido-llc/e2e-monitor:latest` image.
- **Pin a specific version:** Set the Railway service image to a versioned tag instead of `:latest`:
  - `ghcr.io/revido-llc/e2e-monitor:e2e-<version>` (e.g. `e2e-0.26.1`) to freeze the bundled `e2e` runtime.
  - `ghcr.io/revido-llc/e2e-monitor:sha-<7-char-sha>` to freeze an exact commit.

## Local Development

```bash
npm ci
npm test
npm run build
```

To build and smoke-test the production Docker image locally:

```bash
docker build -t e2e-monitor:local .
docker run -d --name e2e-pg -e POSTGRES_PASSWORD=pg -p 5432:5432 postgres:16
DATABASE_URL=postgres://postgres:pg@host.docker.internal:5432/postgres ./scripts/smoke.sh e2e-monitor:local
docker rm -f e2e-pg
```

## Maintainers

Required GitHub repository settings for automated `e2e` updates and Railway deploys:

1. **Allow auto-merge:** Enable in **Settings → General → Pull Requests → Allow auto-merge**. Dependabot opens PRs for `e2e` and `@e2e-dev/web`; patch and minor bumps auto-merge only after CI (unit tests + Docker build + in-container Chromium smoke test) is green. Major bumps never auto-merge.
2. **Branch protection on `main`:** Require pull requests and require the `test` status check (from `.github/workflows/ci.yml`) to pass before merging.
3. **Public GHCR package:** Ensure `ghcr.io/revido-llc/e2e-monitor` package visibility is set to **Public** so Railway templates can pull the image without registry credentials.
