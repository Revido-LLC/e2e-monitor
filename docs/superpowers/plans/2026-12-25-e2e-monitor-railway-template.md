# e2e Monitor (Railway Template) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a 1-click self-hosted AI Synthetic Monitor & E2E Test Runner powered by `e2e-inc/e2e` (`e2e` + `@e2e-dev/web`), shipped as a pre-built GHCR Docker image that stays current with upstream `e2e` releases automatically, and published as a Railway Marketplace template (image + Postgres + Volume).

**Architecture:** A single Node 22 + TypeScript service (Hono HTTP server + server-rendered dashboard + `croner` in-process scheduler + `e2e` CLI/Chromium runner) paired with Railway Postgres for checks/runs metadata and a Railway Volume (`/data`) for persistent `e2e` replay caches and run artifacts. GitHub Actions builds the image (Chromium baked in) and pushes it to `ghcr.io/revido-llc/e2e-monitor`; Dependabot + an auto-merge workflow keep `e2e`/`@e2e-dev/web` current, gated by a CI suite that includes a real in-container `e2e` smoke run. The Railway template references the image, so new deploys get the latest build in ~15–30s with no build step.

**Tech Stack:** Node.js 22, TypeScript, Hono (`@hono/node-server`), PostgreSQL (`pg`), `e2e`, `@e2e-dev/web`, `ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`, `croner`, `zod`, Vitest, Docker (`node:22-bookworm-slim`), GitHub Actions, GHCR, Dependabot.

**Spec:** This conversation's agreed design (Option 1: self-hosted AI synthetic monitor; pre-built GHCR image; automated upstream updates). No separate spec file.

**Project directory:** `/Users/rodrig/.gemini/antigravity/scratch/e2e-monitor`

## Global Constraints

- Node.js >= 22, TypeScript `"strict": true`, ESM (`"type": "module"`).
- `package-lock.json` is committed; Docker builds use `npm ci` so every image is reproducible from a lockfile.
- Single app container + Railway Postgres + Railway Volume at `/data`. No Redis, no separate frontend build.
- Config only via env vars: `PORT`, `DATABASE_URL`, `ADMIN_PASSWORD`, `DATA_DIR`, `AI_PROVIDER`, `AI_MODEL`, `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `AI_GATEWAY_API_KEY`, `RUN_TIMEOUT_MS`, `MAX_CONCURRENT_RUNS`, `MAX_RUNS_PER_CHECK`, `APP_BASE_URL`.
- **AI provider is auto-detected from whichever key is set.** `AI_PROVIDER` defaults to `auto`; detection order when several keys exist: `AI_GATEWAY_API_KEY` → `ANTHROPIC_API_KEY` → `OPENAI_API_KEY`. An explicit `AI_PROVIDER` (`openai` | `anthropic` | `gateway`) wins. `AI_MODEL` is optional; when empty the provider default from the `DEFAULT_MODELS` constant is used. **No key is valid:** the app boots, script-mode checks run, and steps-mode checks are rejected with `AI steps need an API key — set OPENAI_API_KEY, ANTHROPIC_API_KEY or AI_GATEWAY_API_KEY in Railway Variables`. The Task 1 implementer confirms each `DEFAULT_MODELS` ID against the installed `e2e`/AI SDK packages (run `npx e2e models` if it exists) and records the result in its report.
- GitHub owner: `Revido-LLC`.
- `GET /health` is unauthenticated and returns `200 { "ok": true, "appVersion": string, "e2eVersion": string, "ai": { "provider": string, "model": string } | null }` (never includes keys).
- All other UI and `/api/*` routes require a signed admin session cookie, except `POST /api/trigger/:webhookToken` (authenticated by the check's random `webhook_token`).
- Replay cache per check: `${DATA_DIR}/checks/<checkId>/.e2e`. Run artifacts: `${DATA_DIR}/runs/<runId>/`.
- Image: `ghcr.io/revido-llc/e2e-monitor` (GHCR names are lowercase), platform `linux/amd64`, public package. Tags on every `main` publish: `latest`, `sha-<7-char-sha>`, `e2e-<installed e2e version>`.
- Upstream updates: patch/minor bumps of `e2e`/`@e2e-dev/web` auto-merge only when CI is green; major bumps never auto-merge.

## Review Focus

1. **Upstream `e2e` release breaks the runner:** A new `e2e`/`@e2e-dev/web` version that changes CLI flags, config shape, or report path must fail CI (in-container smoke run in Task 8/9) so the auto-merge never ships a broken `latest` image.
2. **Concurrent / overlapping Chromium runs (OOM):** Webhooks plus cron firing together must never exceed `MAX_CONCURRENT_RUNS` (default `2`); an overlapping run of the same check is recorded `skipped` (scheduled) or returns `409` (manual).
3. **Hung browser or stalled LLM call:** An `e2e run` subprocess exceeding `RUN_TIMEOUT_MS` (default `120000`) is killed and recorded `timeout`, never left `running`. On boot, any rows still `running` are marked `failed` with `errorMessage: 'interrupted by restart'` (redeploys to a new image kill in-flight runs).
4. **Artifact path traversal:** `GET /api/runs/:runId/artifacts/*` rejects anything resolving outside `${DATA_DIR}/runs/<runId>/` (including `%2e%2e%2f`) with `403`.
5. **Escaping in generated `check.e2e.ts`:** Steps or URLs containing `'`, `"`, `` ` ``, `${...}`, or newlines are serialized via `JSON.stringify`, producing valid, non-interpolating TypeScript.

---

## File Structure

```
e2e-monitor/
├── package.json / package-lock.json / tsconfig.json / vitest.config.ts
├── .env.example / .gitignore / .dockerignore
├── Dockerfile
├── README.md                      # Marketplace README + Deploy on Railway button
├── scripts/
│   └── smoke.sh                   # In-container smoke: boots app, runs a real script-mode e2e check
├── .github/
│   ├── dependabot.yml             # npm (e2e group), docker base image, github-actions
│   └── workflows/
│       ├── ci.yml                 # test + build + docker build + smoke (PRs and main)
│       ├── publish.yml            # build & push GHCR image on main / weekly / manual
│       └── dependabot-automerge.yml
├── src/
│   ├── index.ts                   # Load config, migrate, recover interrupted runs, start scheduler + server
│   ├── config.ts
│   ├── version.ts                 # appVersion + installed e2eVersion
│   ├── db/{client,migrate,checks,runs}.ts
│   ├── runner/{generator,executor}.ts
│   ├── alerts/notifier.ts
│   ├── scheduler/scheduler.ts
│   └── server/{app,auth}.ts, server/routes/{api,ui}.ts
└── tests/{config,db,generator,executor,notifier,scheduler,server}.test.ts
```

---

### Task 1: Project Scaffold, Env Config, Version Info, and Postgres Schema

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `.gitignore`
- Create: `src/config.ts`, `src/version.ts`, `src/db/client.ts`, `src/db/migrate.ts`
- Test: `tests/config.test.ts`

**Interfaces:**
- Produces:
  - `loadConfig(env?: NodeJS.ProcessEnv): AppConfig` — `AppConfig = { port: number; databaseUrl: string; adminPassword: string; dataDir: string; ai: ResolvedAi | null; runTimeoutMs: number; maxConcurrentRuns: number; maxRunsPerCheck: number; appBaseUrl?: string }`
  - `type AiProvider = 'openai' | 'anthropic' | 'gateway'`; `type ResolvedAi = { provider: AiProvider; model: string }`
  - `DEFAULT_MODELS: Record<AiProvider, string>` exported from `src/config.ts`
  - `resolveAi(env: NodeJS.ProcessEnv): ResolvedAi | null` — implements the detection rule in Global Constraints; explicit `AI_PROVIDER` without its matching key throws (e.g. `AI_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set`).
  - `getVersions(): { appVersion: string; e2eVersion: string }` — reads own `package.json` version and `e2e/package.json` version via `createRequire`.
  - `createPool(databaseUrl: string): Pool`
  - `runMigrations(pool: Pool): Promise<void>` — idempotent `CREATE TABLE IF NOT EXISTS`:
    - `checks`: `id TEXT PK`, `name TEXT NOT NULL`, `target_url TEXT NOT NULL`, `mode TEXT NOT NULL` (`'steps'|'script'`), `steps_json TEXT NOT NULL`, `script TEXT NOT NULL`, `cron TEXT NOT NULL`, `enabled BOOLEAN NOT NULL DEFAULT true`, `webhook_token TEXT UNIQUE NOT NULL`, `alert_webhook_url TEXT`, `alert_on_recovery BOOLEAN NOT NULL DEFAULT true`, `last_status TEXT`, `created_at`/`updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
    - `runs`: `id TEXT PK`, `check_id TEXT NOT NULL REFERENCES checks(id) ON DELETE CASCADE`, `trigger TEXT NOT NULL` (`'schedule'|'manual'|'webhook'`), `status TEXT NOT NULL` (`'running'|'passed'|'failed'|'timeout'|'skipped'`), `no_cache BOOLEAN NOT NULL DEFAULT false`, `duration_ms INTEGER`, `error_message TEXT`, `report_json JSONB`, `artifacts_json JSONB NOT NULL DEFAULT '[]'`, `started_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `finished_at TIMESTAMPTZ`

- [ ] **Step 1: Create project files and install deps** — deps: `hono`, `@hono/node-server`, `pg`, `croner`, `zod`, `e2e`, `@e2e-dev/web`, `ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`; dev: `typescript`, `tsx`, `vitest`, `@types/node`, `@types/pg`. Scripts: `build` (`tsc`), `start` (`node dist/index.js`), `dev` (`tsx watch src/index.ts`), `test` (`vitest run`).
- [ ] **Step 2: Write failing tests in `tests/config.test.ts`** — defaults (`port: 3000`, `dataDir: './data'`, `runTimeoutMs: 120000`, `maxConcurrentRuns: 2`, `maxRunsPerCheck: 50`); throws on missing `DATABASE_URL` / `ADMIN_PASSWORD`; throws on invalid `AI_PROVIDER` or `MAX_CONCURRENT_RUNS=0`. `resolveAi`: no keys → `null`; only `OPENAI_API_KEY` → `{ provider: 'openai', model: DEFAULT_MODELS.openai }`; only `ANTHROPIC_API_KEY` → anthropic; all three keys → gateway; `OPENAI_API_KEY` + `ANTHROPIC_API_KEY` → anthropic; `AI_PROVIDER=openai` with all keys → openai; `AI_MODEL=x` overrides model; `AI_PROVIDER=anthropic` with only `OPENAI_API_KEY` throws. `getVersions().e2eVersion` matches `/^\d+\.\d+\.\d+/`.
- [ ] **Step 3: Run `npx vitest run tests/config.test.ts`** — Expected: FAIL (module not found).
- [ ] **Step 4: Implement `src/config.ts`, `src/version.ts`, `src/db/client.ts`, `src/db/migrate.ts`.**
- [ ] **Step 5: Run `npx vitest run tests/config.test.ts`** — Expected: PASS.
- [ ] **Step 6: Commit** — `feat: scaffold project, env config, versions, and migrations`

---

### Task 2: Checks & Runs Repositories

**Files:**
- Create: `src/db/checks.ts`, `src/db/runs.ts`
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: `Pool` (Task 1)
- Produces:
  - Types: `CheckStep = { type: 'act' | 'assert'; text: string }`; `Check = { id; name; targetUrl; mode: 'steps' | 'script'; steps: CheckStep[]; script: string; cron: string; enabled: boolean; webhookToken: string; alertWebhookUrl: string | null; alertOnRecovery: boolean; lastStatus: RunStatus | null; createdAt: Date; updatedAt: Date }`; `CreateCheckInput` / `UpdateCheckInput` (Check minus id/token/timestamps/lastStatus; Update is `Partial`); `RunStatus`, `RunTrigger`; `Run = { id; checkId; trigger; status; noCache; durationMs: number | null; errorMessage: string | null; reportJson: unknown | null; artifacts: string[]; startedAt: Date; finishedAt: Date | null }`
  - `createChecksRepo(pool)` → `{ listChecks(): Promise<Check[]>; getCheck(id): Promise<Check | null>; getCheckByWebhookToken(token): Promise<Check | null>; createCheck(input): Promise<Check>; updateCheck(id, input): Promise<Check | null>; deleteCheck(id): Promise<boolean>; updateCheckLastStatus(id, status): Promise<void> }`
  - `createRunsRepo(pool)` → `{ createRun({ checkId, trigger, noCache }): Promise<Run>; finishRun(id, { status, durationMs, errorMessage, reportJson, artifacts }): Promise<Run>; listRunsForCheck(checkId, limit = 50): Promise<Run[]>; getRun(id): Promise<Run | null>; pruneOldRuns(checkId, keepCount): Promise<string[]>; failInterruptedRuns(): Promise<number> }`
  - IDs via `crypto.randomUUID()`; `webhookToken` via `crypto.randomBytes(24).toString('base64url')`. `pruneOldRuns` returns deleted run IDs so the caller can delete their artifact dirs.

- [ ] **Step 1: Write failing tests in `tests/db.test.ts`** against a fake `Pool` (records `query(text, params)`, returns canned rows): row→camelCase mapping, `createCheck` generates a 32-char token, `updateCheck` only sets provided fields and bumps `updated_at`, `finishRun` sets `finished_at`, `pruneOldRuns(id, 50)` returns deleted IDs, `failInterruptedRuns` updates `status='running'` rows to `failed` with `'interrupted by restart'`.
- [ ] **Step 2: Run `npx vitest run tests/db.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/db/checks.ts` and `src/db/runs.ts`.**
- [ ] **Step 4: Run `npx vitest run tests/db.test.ts`** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: add checks and runs repositories`

---

### Task 3: `e2e` Config & Test File Generator

**Files:**
- Create: `src/runner/generator.ts`
- Test: `tests/generator.test.ts`

**Interfaces:**
- Consumes: `Check`, `CheckStep` (Task 2)
- Produces:
  - `generateE2EConfig(check: Pick<Check, 'targetUrl'>, ai: ResolvedAi | null): string` — emits `e2e.config.ts` with one target `{ name: 'web', engine: web(), app: { url } }`; when `ai` is set, adds `agents.default.model` = `openai(model)` / `anthropic(model)` / `gateway(model)`; when `null`, omits `agents` and the AI imports. (`ResolvedAi` from Task 1.)
  - `generateE2ETest(check: Pick<Check, 'name' | 'mode' | 'steps' | 'script'>): string` — `'steps'` mode emits one `test(...)` that calls `await app.open('/')`, then `agent.act(text)` / `agent.assert(text)` in order; `'script'` mode returns `script` verbatim.
  - **Isolation rule:** all `e2e`-specific import names and call shapes live only in this file, so an upstream API change is a one-file fix.

- [ ] **Step 1: Write failing tests** — config output for each provider contains the right import + model call and `JSON.stringify(targetUrl)`; `ai: null` output contains no `agents` and no `@ai-sdk`/`gateway` import; steps mode emits calls in order; script mode is verbatim; **Review Focus #5:** step text `` it's "quoted" `tick` ${process.env.SECRET}\nnext `` appears only as its `JSON.stringify` form and the output contains no raw `${process.env`.
- [ ] **Step 2: Run `npx vitest run tests/generator.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/runner/generator.ts`.**
- [ ] **Step 4: Run `npx vitest run tests/generator.test.ts`** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: add e2e config and test generator`

---

### Task 4: Subprocess Executor, Concurrency Limiter, Timeout & Artifact Archiver

**Files:**
- Create: `src/runner/executor.ts`
- Test: `tests/executor.test.ts`

**Interfaces:**
- Consumes: `generateE2EConfig`, `generateE2ETest` (Task 3); `Check` (Task 2)
- Produces:
  - `ExecutionResult = { status: 'passed' | 'failed' | 'timeout' | 'skipped'; durationMs: number; errorMessage: string | null; reportJson: Record<string, unknown> | null; artifacts: string[]; stdout: string; stderr: string }`
  - `createExecutor(opts: { dataDir: string; ai: ResolvedAi | null; runTimeoutMs: number; maxConcurrentRuns: number; spawnFn?: typeof spawn })` → `{ executeCheck(check: Check, runId: string, opts?: { noCache?: boolean }): Promise<ExecutionResult>; isCheckRunning(checkId: string): boolean }`
  - Command: `node_modules/.bin/e2e run check.e2e.ts` (+ `--no-cache`), `cwd = ${dataDir}/checks/${check.id}`, env inherits `process.env` plus `CI=1`. Reads `.e2e/report.json`; copies `.e2e/results/**` into `${dataDir}/runs/${runId}/`; `artifacts` = relative paths. stdout/stderr capped at 64 KB each. `.e2e/` cache dir is never deleted between runs.

- [ ] **Step 1: Write failing tests** (fake `spawnFn` emitting exit codes; temp `dataDir`): exit 0 + report → `passed` with files written and artifacts copied; `noCache` adds `--no-cache`; exit 1 → `failed` with stderr tail as `errorMessage`; missing report → `failed` with `errorMessage` containing `report.json`; **Review Focus #2:** same `check.id` while running → `skipped`; 3 checks with `maxConcurrentRuns: 2` never have >2 live spawns; **Review Focus #3:** a spawn that never exits with `runTimeoutMs: 50` is killed (`SIGKILL`) and returns `timeout`.
- [ ] **Step 2: Run `npx vitest run tests/executor.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/runner/executor.ts`.**
- [ ] **Step 4: Run `npx vitest run tests/executor.test.ts`** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: add e2e executor with concurrency and timeout controls`

---

### Task 5: Webhook Alert Notifier (Slack, Discord, Generic)

**Files:**
- Create: `src/alerts/notifier.ts`
- Test: `tests/notifier.test.ts`

**Interfaces:**
- Consumes: `Check`, `RunStatus` (Task 2)
- Produces: `sendAlert(params: { check: Check; runId: string; previousStatus: RunStatus | null; newStatus: RunStatus; durationMs: number; errorMessage: string | null; appBaseUrl?: string; fetchFn?: typeof fetch }): Promise<{ sent: boolean; reason?: string }>`
  - Sends when `newStatus` ∈ {`failed`,`timeout`} and `previousStatus` ∉ {`failed`,`timeout`} (no repeat spam), or recovery (`previousStatus` ∈ {`failed`,`timeout`} → `passed`, if `alertOnRecovery`). Never for `skipped`.
  - Payload by URL: `hooks.slack.com` → `{ text, blocks }`; `discord.com/api/webhooks` / `discordapp.com/api/webhooks` → `{ content, embeds }`; else `{ event: 'check.failed' | 'check.recovered', check: { id, name, targetUrl }, runId, status, durationMs, errorMessage, runUrl }`. `runUrl` = `${appBaseUrl}/runs/${runId}` when set.
  - `AbortSignal.timeout(10_000)`; never throws.

- [ ] **Step 1: Write failing tests** — skip with no URL; skip `passed→passed` and `failed→failed`; send on `passed→failed` and `null→timeout`; recovery respects `alertOnRecovery`; Slack/Discord/generic payload shapes; returns `{ sent: false }` without throwing on rejected fetch and HTTP 500.
- [ ] **Step 2: Run `npx vitest run tests/notifier.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/alerts/notifier.ts`.**
- [ ] **Step 4: Run `npx vitest run tests/notifier.test.ts`** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: add slack, discord, and generic webhook notifier`

---

### Task 6: Cron Scheduler & Run Orchestrator

**Files:**
- Create: `src/scheduler/scheduler.ts`
- Test: `tests/scheduler.test.ts`

**Interfaces:**
- Consumes: `ChecksRepo`, `RunsRepo` (Task 2), executor (Task 4), `sendAlert` (Task 5), `AppConfig.maxRunsPerCheck`, `appBaseUrl`
- Produces: `createScheduler(deps: { checks; runs; executor; sendAlert; dataDir: string; maxRunsPerCheck: number; appBaseUrl?: string })` → `{ syncAll(): Promise<void>; upsertJob(check: Check): void; removeJob(checkId: string): void; triggerCheck(checkId: string, trigger: RunTrigger, opts?: { noCache?: boolean }): Promise<Run>; getNextRun(checkId: string): Date | null; stopAll(): void }`
  - `triggerCheck`: create run → execute → `finishRun` → `updateCheckLastStatus` (skip for `skipped`) → `sendAlert` (errors swallowed) → `pruneOldRuns(checkId, maxRunsPerCheck)` and `rm -rf` each pruned run's artifact dir. `croner` jobs use `protect: true`.

- [ ] **Step 1: Write failing tests** with fakes: `syncAll` schedules only enabled checks; `upsertJob` replaces on cron change and removes when disabled; `triggerCheck` calls collaborators in order with correct `previousStatus`; `skipped` result leaves `lastStatus` untouched; pruned run dirs are deleted; `stopAll` stops every job.
- [ ] **Step 2: Run `npx vitest run tests/scheduler.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement `src/scheduler/scheduler.ts`.**
- [ ] **Step 4: Run `npx vitest run tests/scheduler.test.ts`** — Expected: PASS.
- [ ] **Step 5: Commit** — `feat: add cron scheduler and run orchestrator`

---

### Task 7: Auth, REST API, Artifact Streaming, Dashboard UI & Entrypoint

**Files:**
- Create: `src/server/auth.ts`, `src/server/routes/api.ts`, `src/server/routes/ui.ts`, `src/server/app.ts`, `src/index.ts`
- Test: `tests/server.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `getVersions` (Task 1), repos (Task 2), scheduler (Task 6)
- Produces: `createApp(deps: { config: AppConfig; checks; runs; scheduler; versions: { appVersion: string; e2eVersion: string } }): Hono`
  - Auth: cookie `e2em_session` = `<issuedAtMs>.<HMAC-SHA256(issuedAtMs, key)>`, key = SHA-256 of `ADMIN_PASSWORD`; `HttpOnly; SameSite=Lax; Path=/`, `Secure` when request is https; valid 7 days; password compared with `timingSafeEqual`. Changing `ADMIN_PASSWORD` invalidates sessions.
  - Routes:
    - `GET /health` → `{ ok: true, appVersion, e2eVersion, ai: { provider, model } | null }` (public)
    - `GET /login`, `POST /login`, `POST /logout`
    - UI: `GET /`, `GET /checks/new`, `GET /checks/:id`, `GET /runs/:runId` — footer shows `appVersion`, `e2eVersion`, and `AI: <provider> · <model>` or `AI: not configured`. When `config.ai` is `null`, every page shows a banner: "AI steps are off. Add OPENAI_API_KEY, ANTHROPIC_API_KEY or AI_GATEWAY_API_KEY in Railway → Variables to write checks in plain English. Script checks still work." and the check editor defaults to script mode with the steps option disabled.
    - `GET|POST /api/checks`, `PATCH|DELETE /api/checks/:id` (zod-validated; cron validated by constructing a paused `Cron`; `mode: 'steps'` while `config.ai` is `null` → `400` with the Global Constraints message); writes call `scheduler.upsertJob`/`removeJob`
    - `POST /api/checks/:id/run` `{ noCache?: boolean }` → `202 { runId }`, or `409` if `executor.isCheckRunning`
    - `GET /api/checks/:id/runs`, `GET /api/runs/:runId`, `GET /api/runs/:runId/artifacts/*`
    - `POST /api/trigger/:webhookToken` (public) → `202 { runId }`, `404` unknown token
  - `src/index.ts`: `loadConfig` → `createPool` → `runMigrations` → `runs.failInterruptedRuns()` → build executor/scheduler → `scheduler.syncAll()` → serve on `0.0.0.0:${port}`; on `SIGTERM`/`SIGINT` call `stopAll()`, close server and pool.

- [ ] **Step 1: Write failing tests** via `app.request()`: `/health` public, includes `e2eVersion` and `ai`, and its body never contains the API key value; with `ai: null`, creating a steps-mode check → `400` and the dashboard HTML contains the banner text; `/api/checks` → `401` unauthenticated; wrong password → `401`, right password sets cookie with `HttpOnly`; authenticated create/patch/delete call scheduler; invalid cron → `400`; manual run while running → `409`; trigger bad token `404`, good token `202`; **Review Focus #4:** `../../etc/passwd` and `%2e%2e%2f` artifact paths → `403`.
- [ ] **Step 2: Run `npx vitest run tests/server.test.ts`** — Expected: FAIL.
- [ ] **Step 3: Implement the server files and `src/index.ts`.**
- [ ] **Step 4: Run `npm test && npm run build`** — Expected: all suites PASS, zero TS errors.
- [ ] **Step 5: Commit** — `feat: add auth, REST API, artifact streaming, dashboard, entrypoint`

---

### Task 8: Production Dockerfile, In-Container Smoke Test & README

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `scripts/smoke.sh`, `README.md`

**Interfaces:**
- `Dockerfile` (multi-stage, `node:22-bookworm-slim`):
  - build stage: `npm ci`, `npm run build`, `npm prune --omit=dev`
  - runtime stage: `ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright DATA_DIR=/data NODE_ENV=production`; copy `dist/`, `node_modules/`, `package.json`; `RUN npx e2e-web install chromium --with-deps` (from `@e2e-dev/web`), then remove apt lists; `EXPOSE 3000`; `CMD ["node", "dist/index.js"]`.
  - OCI labels: `org.opencontainers.image.source`, `.version` (via build args `APP_VERSION`, `E2E_VERSION`).
- `scripts/smoke.sh <image>`: assumes a Postgres reachable at `$DATABASE_URL`; starts the container with `ADMIN_PASSWORD=smoke`, waits ≤60s for `GET /health` = 200, then `docker exec`s a **script-mode** `e2e run` (no model / API key) that opens `http://localhost:3000/login` and asserts the "Sign in" heading is visible; exits non-zero on any failure. This is the gate that catches breaking upstream releases (Review Focus #1).
- `README.md`: what it is, "Deploy on Railway" button (template URL filled in Task 10), env var table, plain-English check example, GitHub Actions / Railway deploy-webhook snippet calling `POST /api/trigger/<token>`, replay-cache explanation (why steady runs cost ~0 tokens), and **"Updating"** section: redeploy the service in Railway to pull the newest `latest` image; pin `e2e-<version>` or `sha-<sha>` tags to freeze.

- [ ] **Step 1: Create the four files.**
- [ ] **Step 2: Run `docker build -t e2e-monitor:local .`** — Expected: success. (If Docker isn't available locally, this step runs in CI in Task 9.)
- [ ] **Step 3: Run `docker run -d --name pg -e POSTGRES_PASSWORD=pg -p 5432:5432 postgres:16 && DATABASE_URL=postgres://postgres:pg@host.docker.internal:5432/postgres ./scripts/smoke.sh e2e-monitor:local`** — Expected: prints `SMOKE OK`, exit 0.
- [ ] **Step 4: Commit** — `chore: add Dockerfile, smoke test, and README`

---

### Task 9: GitHub Automation — CI, GHCR Publish, Dependabot Auto-Update

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/publish.yml`, `.github/workflows/dependabot-automerge.yml`, `.github/dependabot.yml`

**Interfaces:**
- `ci.yml` — on `pull_request` and `push` to `main`. Job `test` (required status check): `actions/setup-node@v4` (22, npm cache) → `npm ci` → `npm test` → `npm run build` → `docker build -t e2e-monitor:ci .` → `scripts/smoke.sh e2e-monitor:ci` with a `postgres:16` service container.
- `publish.yml` — on `push` to `main`, `schedule: '0 6 * * 1'` (weekly rebuild for base-image/Chromium security patches), and `workflow_dispatch`. `permissions: { contents: read, packages: write }`. Steps: checkout → read `E2E_VERSION` from `node_modules`-free source (`node -p "require('./package-lock.json').packages['node_modules/e2e'].version"`) → `docker/login-action@v3` (ghcr, `GITHUB_TOKEN`) → `docker/metadata-action@v5` tags `latest`, `sha-<short>`, `e2e-${E2E_VERSION}` → `docker/build-push-action@v6` (`platforms: linux/amd64`, GHA cache, build args) → run `scripts/smoke.sh` against the pushed digest before tagging is considered done (job fails loudly if smoke fails).
- `dependabot.yml` — `npm` daily with group `e2e` (`patterns: ['e2e', '@e2e-dev/*']`) and a weekly group for everything else; `docker` (base image) weekly; `github-actions` monthly.
- `dependabot-automerge.yml` — on `pull_request` from `dependabot[bot]`: `dependabot/fetch-metadata@v2`; if `update-type` is `version-update:semver-patch` or `semver-minor` → `gh pr merge --auto --squash`; if `semver-major` → add label `needs-review` and comment "Major upstream bump — review e2e changelog before merging."
- Repo settings (manual, documented in README "Maintainers"): enable "Allow auto-merge", protect `main` requiring the `test` check, set GHCR package visibility to **public** (Railway pulls anonymously).

- [ ] **Step 1: Create the four files.**
- [ ] **Step 2: Validate syntax** — Run: `npx --yes @action-validator/cli .github/workflows/ci.yml .github/workflows/publish.yml .github/workflows/dependabot-automerge.yml` — Expected: no errors.
- [ ] **Step 3: Push repo to `github.com/Revido-LLC/e2e-monitor`, apply repo settings, confirm first `publish` run** — Expected: `ghcr.io/revido-llc/e2e-monitor:latest` exists and `docker pull` works without auth. (Pushing and repo settings need the user's go-ahead.)
- [ ] **Step 4: Prove the update loop** — temporarily pin `e2e` one minor version back in `package.json`, push, trigger Dependabot (Insights → Dependency graph → Dependabot → "Check for updates"). Expected: Dependabot PR opens, CI goes green, PR auto-merges, `publish` pushes a new `e2e-<new version>` tag.
- [ ] **Step 5: Commit** — `ci: add CI, GHCR publish, and dependabot auto-update`

---

### Task 10: Railway Template (Image + Postgres + Volume) & Publish

**Files:**
- Modify: `README.md` (insert real template deploy button URL)

**Interfaces (template composition):**
- Service `e2e-monitor`: source image `ghcr.io/revido-llc/e2e-monitor:latest`; volume mounted at `/data`; public HTTP domain on port `3000`; healthcheck path `/health`, timeout `60`s; restart policy on failure.
- Service `Postgres`: Railway's Postgres.
- Variables on `e2e-monitor`: `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `ADMIN_PASSWORD=${{secret(24)}}`, `DATA_DIR=/data`, `PORT=3000`, `APP_BASE_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}`, and three **optional** inputs, each described as "Paste one key — the app picks the provider automatically. Leave all empty to use script checks only.": `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AI_GATEWAY_API_KEY` (description adds: "One key, many models — Vercel AI Gateway"). Optional `AI_MODEL` ("Leave empty for a sensible default"). `AI_PROVIDER` is not exposed.

- [ ] **Step 1: Create a Railway project with the two services, volume, and variables above** (Railway MCP / CLI).
- [ ] **Step 2: Verify the live deployment** — deployment status `SUCCESS`; `GET https://<domain>/health` → `200` with `e2eVersion`; log in with the generated `ADMIN_PASSWORD`; create a steps-mode check against `https://example.com` ("assert the page heading says Example Domain"); manual run → `passed`; second run shows replay-cache hit (no model tokens in `report.json`).
- [ ] **Step 3: Convert the project to a template** (dashboard "Create Template" or `railway templates create`), with name **"AI E2E Monitor — powered by e2e"**, category Monitoring/Testing, overview from README.
- [ ] **Step 4: User publishes to the Marketplace** (requires the user's account + kickback/payout profile) and enables Central Station template-queue notifications for the +10% support kickback.
- [ ] **Step 5: Update README deploy button with the template URL, commit** — `docs: add Railway template deploy button`

---

## Self-Review Notes

- **Spec coverage:** dashboard + `ADMIN_PASSWORD` auth (T7); steps + script modes (T3); cron + deploy-webhook triggers (T6, T7); Slack/Discord/generic alerts (T5); replay cache + artifacts on Volume (T4); Postgres (T1–2); pre-built GHCR image with Chromium baked in (T8–9); automatic upstream `e2e` updates with safety gate (T9); Railway template + publish for kickbacks (T10).
- **Update model, stated plainly:** Docker-image templates don't get Railway's in-dashboard "update available" banner. Existing users get new versions by redeploying (pulls newest `latest`); new deployers always get the newest image. Versions are visible in `/health` and the dashboard footer so users can see when they're behind.
- **Type consistency:** `AppConfig`, `Check`, `Run`, `RunStatus`, `RunTrigger`, `ExecutionResult`, `getVersions` are consistent across tasks.

## Open Decisions

- Resolved: owner `Revido-LLC`; AI provider auto-detected from whichever key is set (see Global Constraints).
- `e2e` API details (import names, `e2e-web install` binary, report path) are taken from e2e.com docs and isolated to `generator.ts`, `executor.ts`, and `Dockerfile`; Task 1 install will confirm them against the real packages.
