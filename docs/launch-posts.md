# Launch Posts — e2e Monitor (Railway Template)

All links include your Railway referral code (`J2gO8t`, gives new users \$20 in free credits + earns you 15% referral commission on top of your 15%–25% template kickback).

---

## 1. X / Twitter (attach a 30–45s screen recording!)

Just launched a 1-click self-hosted AI E2E Monitor template on @Railway — powered by @e2e's open-source browser framework + headless Chromium.

• Plain-English AI checks or TypeScript scripts
• Zero required config fields (auto-detects OpenRouter, OpenAI, Anthropic, AI Gateway, Gemini, Grok, or Ollama)
• Replay cache (~0 LLM tokens on steady runs)
• Cron schedules + deploy webhooks + Slack/Discord alerts

Deploy in ~60s (includes \$20 Railway credit for new accounts):
https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t

OSS repo: https://github.com/Revido-LLC/e2e-monitor

---

## 2. `e2e` Discord

Hey everyone! I wrapped `e2e` + `@e2e-dev/web` into an open-source, self-hosted synthetic monitor & cron runner (`e2e-monitor`) with a 1-click Railway template:

- Pre-built GHCR image with Chromium baked in (auto-rebuilt + smoke-tested on every upstream `e2e` release)
- Dashboard + Postgres + persistent `/data` volume so `.e2e` replay caches persist across redeploys (~0 tokens on steady runs)
- Auto-detects OpenRouter, Vercel AI Gateway, Anthropic, OpenAI, Gemini, xAI, or any OpenAI-compatible `/v1` endpoint (or pure script mode with no key)
- Webhook triggers (`POST /api/trigger/<token>`) + Slack/Discord/generic failure & recovery alerts
- Zero required fields to deploy — click **Create Example Check** on first boot to verify Chromium immediately

Repo: https://github.com/Revido-LLC/e2e-monitor
Railway template: https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t

Would love feedback on what to add next!

---

## 3. `r/selfhosted`

**Title:** `I built an open-source, self-hosted AI E2E synthetic monitor (Checkly alternative) powered by e2e.com + headless Chromium`

**Body:**
Hosted synthetic monitors get expensive fast when you run real browser checks every few minutes. I wanted something simple I could self-host with one container + Postgres, so I built **e2e-monitor** on top of the open-source `e2e` (`e2e-inc/e2e`) framework.

**What it does:**
- Write browser checks in **plain English** (`act` / `assert` steps) or **TypeScript** (`@e2e-dev/web`)
- Uses `e2e`'s **replay cache** on `/data` so steady scheduled runs replay cached actions directly in Chromium with **~0 LLM tokens**
- Run checks on a **cron schedule** or trigger them from CI/CD via `POST /api/trigger/<webhookToken>`
- **Slack, Discord, and generic webhook alerts** on failure, timeout, and recovery (with screenshots + `report.json` in a dark-mode dashboard)
- Auto-detects **OpenRouter, Vercel AI Gateway, Anthropic, OpenAI, Google Gemini, xAI Grok, or any OpenAI-compatible `/v1` endpoint** (Ollama, vLLM, LiteLLM) — or leave all keys empty for pure TypeScript script checks
- Hardened runner: `MAX_CONCURRENT_RUNS` semaphore, single-flight overlap locking, process-group `SIGKILL` on timeout, HMAC-signed cookie auth, sandboxed CSP on artifacts, and secrets stripped from subprocess env

**Repo (Docker + CI + docs):** https://github.com/Revido-LLC/e2e-monitor
**1-click Railway template:** https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t (disclosure: referral link gives new users \$20 credits)

Happy to answer questions or take feature requests!

---

## 4. Hacker News (`Show HN`)

**Title:** `Show HN: e2e-monitor – Self-hosted AI synthetic browser monitor powered by e2e.com`
**URL:** `https://github.com/Revido-LLC/e2e-monitor`

**First comment:**
Hi HN — I built `e2e-monitor`, a thin self-hosted wrapper around the open-source `e2e` (`e2e-inc/e2e`) browser testing framework that turns it into a scheduled synthetic monitor / post-deploy QA gate (a lightweight self-hosted alternative to Checkly or Datadog Synthetics).

Why it exists: `e2e` is a great CLI/framework with a replay cache (resolved AI steps are cached and replayed directly against Chromium on future runs, so steady runs use ~0 LLM tokens), but it doesn't ship a persistent server/dashboard. `e2e-monitor` wraps it in a single Node 22 + Hono + Postgres + Chromium container with:

- Plain-English `steps` mode or raw `@e2e-dev/web` TypeScript `script` mode (works with zero API keys)
- Persistent `/data` volume for `.e2e` replay caches and run artifacts (`report.json` + screenshots)
- Cron scheduling (`croner`) + token-authenticated `POST /api/trigger/:token` deploy webhooks
- Slack, Discord, and generic webhook failure/recovery alerts
- Concurrency cap, per-check overlap protection, process-group timeout kills, and automatic secret stripping from test subprocesses

Docker image is rebuilt and end-to-end smoke-tested (real Postgres + real Chromium check) in GitHub Actions on upstream `e2e` releases via Dependabot.

Source: https://github.com/Revido-LLC/e2e-monitor
One-click deploy on Railway: https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t

Feedback welcome!
