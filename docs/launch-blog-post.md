---
title: "How to Self-Host an AI E2E Synthetic Monitor (Checkly Alternative) on Railway in 30 Seconds"
description: "Deploy an open-source, self-hosted AI browser testing and uptime monitor powered by e2e.com and headless Chromium — with a replay cache that keeps steady runs at ~0 LLM tokens."
tags: [testing, playwright, ai, monitoring, selfhosted, railway]
canonical_url: "https://revido.co/blog/self-hosted-ai-e2e-monitoring-railway"
---

# How to Self-Host an AI E2E Synthetic Monitor (Checkly Alternative) on Railway in 30 Seconds

Hosted synthetic monitoring tools like Checkly and Datadog Synthetics get expensive fast once you run real headless Chromium checks every few minutes across production flows.

We built **[`e2e-monitor`](https://github.com/Revido-LLC/e2e-monitor)** — an open-source, self-hosted synthetic monitoring and E2E test runner powered by [`e2e` (`e2e.com`)](https://e2e.com) and real headless Chromium — and packaged it as a **zero-config, 1-click Railway template**.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t)

*(New to Railway? That link includes \$20 in free credits upon signup.)*

---

## Why `e2e` + Self-Hosting Is Different

Traditional Playwright monitors break whenever a CSS selector or DOM wrapper changes. Pure AI browser agents are resilient, but calling an LLM every 5 minutes burns through API credits.

`e2e` solves both problems with a **replay cache**:

1. Write a check in plain English — e.g. *"Click Sign in, enter credentials, verify the dashboard heading is visible"* — or write a deterministic `@e2e-dev/web` TypeScript test.
2. On the **first run**, the AI model explores the page and resolves your steps into cached browser actions stored on your persistent `/data` volume.
3. On **every scheduled run after that**, `e2e` replays those cached actions directly against Chromium — costing **~0 LLM tokens** while your UI stays green.
4. When your UI changes, trigger **Run Without Cache** (or call the webhook with `{ "noCache": true }`) to re-record automatically.

## What You Get in One Click

Deploying the template provisions two services wired over Railway private networking with **zero required fields**:

- **`e2e-monitor` container** (`ghcr.io/revido-llc/e2e-monitor:latest`) with headless Chromium baked in, a dark-mode SSR dashboard, REST API, and `croner` scheduler.
- **PostgreSQL 18** for checks, run history, and stats (private network only — no exposed DB port).
- **Persistent `/data` volume** preserving per-check `.e2e` replay caches and run artifacts (screenshots + `report.json`) across redeploys.
- **Auto-generated `ADMIN_PASSWORD`**, `PORT=3000`, `/health` checks, and restart policies configured automatically.

### Works With Any AI Provider (or Zero Keys)

Paste **any one** optional key in Railway Variables and the app auto-detects the provider — no config flags required:

- **OpenRouter** (`OPENROUTER_API_KEY`)
- **Vercel AI Gateway** (`AI_GATEWAY_API_KEY`)
- **Anthropic** (`ANTHROPIC_API_KEY`)
- **OpenAI** (`OPENAI_API_KEY`)
- **Google Gemini** (`GOOGLE_GENERATIVE_AI_API_KEY`)
- **xAI Grok** (`XAI_API_KEY`)
- **Any OpenAI-compatible `/v1` endpoint** (`OPENAI_COMPATIBLE_BASE_URL` + optional `OPENAI_COMPATIBLE_API_KEY` for Ollama, vLLM, LiteLLM, etc.)

Leave all keys empty and the app still runs **TypeScript script-mode checks** with zero LLM cost.

## Quick Start (30 Seconds)

1. Click **[Deploy on Railway](https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t)** and click **Deploy**.
2. Wait ~60 seconds for `Postgres` and `e2e-monitor` to turn green.
3. Open your generated `*.up.railway.app` URL and sign in with the auto-generated `ADMIN_PASSWORD` (found in `e2e-monitor` → **Variables**).
4. Click **Create Example Check** → **Run Now** — watch it pass in headless Chromium in ~2 seconds with live auto-refresh.

## Post-Deploy QA Gates + Alerts

Every check gets a unique webhook trigger URL you can call from GitHub Actions or Railway deploy webhooks without sharing your admin password:

```bash
curl -X POST "https://your-monitor.up.railway.app/api/trigger/<webhookToken>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Add a **Slack**, **Discord**, or generic webhook URL on any check to get alerted on failure, timeout, and recovery (with links directly to the failing run and screenshots).

## Kept Up to Date Automatically

The Docker image is built and end-to-end smoke-tested (real Postgres + real Chromium run) by GitHub Actions on every push to `main`, every weekly security rebuild, and every upstream `e2e` release. Redeploy your service in Railway anytime to pull the latest image.

- **Template:** https://railway.com/deploy/ai-e2e-monitor-e2ecom?referralCode=J2gO8t
- **Source code:** https://github.com/Revido-LLC/e2e-monitor

---

*Built by [Revido](https://revido.co) — we ship production web apps, MVPs, and AI automation for fast-moving teams.*
