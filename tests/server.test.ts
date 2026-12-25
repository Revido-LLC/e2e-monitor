import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import type { Check, ChecksRepo, CreateCheckInput, UpdateCheckInput } from '../src/db/checks.js';
import type { Run, RunsRepo, RunTrigger } from '../src/db/runs.js';
import type { Executor } from '../src/runner/executor.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { createApp } from '../src/server/app.js';
import { AI_REQUIRED_ERROR, resolveArtifactPath } from '../src/server/routes/api.js';
import { AI_OFF_BANNER } from '../src/server/routes/ui.js';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    databaseUrl: 'postgres://localhost:5432/test',
    adminPassword: 'super-secret-admin-password',
    dataDir: '/tmp/e2e-monitor-test',
    ai: { provider: 'openai', model: 'gpt-6-luna' },
    runTimeoutMs: 120000,
    maxConcurrentRuns: 2,
    maxRunsPerCheck: 50,
    appBaseUrl: 'https://monitor.example.com',
    ...overrides,
  };
}

function makeFakeDeps(config: AppConfig) {
  const checksStore = new Map<string, Check>();
  const runsStore = new Map<string, Run>();
  let checkSeq = 1;
  let runSeq = 1;

  const checks: ChecksRepo = {
    listChecks: vi.fn(async () => [...checksStore.values()]),
    getCheck: vi.fn(async (id: string) => checksStore.get(id) ?? null),
    getCheckByWebhookToken: vi.fn(async (token: string) => {
      for (const c of checksStore.values()) {
        if (c.webhookToken === token) return c;
      }
      return null;
    }),
    createCheck: vi.fn(async (input: CreateCheckInput) => {
      const id = `check-${checkSeq++}`;
      const now = new Date();
      const check: Check = {
        ...input,
        id,
        webhookToken: `tok-${id}`,
        lastStatus: null,
        createdAt: now,
        updatedAt: now,
      };
      checksStore.set(id, check);
      return check;
    }),
    updateCheck: vi.fn(async (id: string, input: UpdateCheckInput) => {
      const existing = checksStore.get(id);
      if (!existing) return null;
      const updated: Check = {
        ...existing,
        ...input,
        updatedAt: new Date(),
      };
      checksStore.set(id, updated);
      return updated;
    }),
    deleteCheck: vi.fn(async (id: string) => checksStore.delete(id)),
    updateCheckLastStatus: vi.fn(async (id: string, status) => {
      const existing = checksStore.get(id);
      if (existing) existing.lastStatus = status;
    }),
  };

  const runs: RunsRepo = {
    createRun: vi.fn(async (input) => {
      const id = `run-${runSeq++}`;
      const run: Run = {
        id,
        checkId: input.checkId,
        trigger: input.trigger,
        status: 'running',
        noCache: input.noCache ?? false,
        durationMs: null,
        errorMessage: null,
        reportJson: null,
        artifacts: [],
        startedAt: new Date(),
        finishedAt: null,
      };
      runsStore.set(id, run);
      return run;
    }),
    finishRun: vi.fn(async (id, input) => {
      const existing = runsStore.get(id);
      if (!existing) throw new Error(`Run not found: ${id}`);
      const finished: Run = { ...existing, ...input, finishedAt: new Date() };
      runsStore.set(id, finished);
      return finished;
    }),
    listRunsForCheck: vi.fn(async (checkId: string, limit = 50) =>
      [...runsStore.values()].filter((r) => r.checkId === checkId).slice(0, limit),
    ),
    listRunIdsForCheck: vi.fn(async (checkId: string) =>
      [...runsStore.values()].filter((r) => r.checkId === checkId).map((r) => r.id),
    ),
    getRun: vi.fn(async (id: string) => runsStore.get(id) ?? null),
    pruneOldRuns: vi.fn(async () => []),
    failInterruptedRuns: vi.fn(async () => 0),
  };

  const runningSet = new Set<string>();
  const executor: Pick<Executor, 'isCheckRunning'> = {
    isCheckRunning: vi.fn((checkId: string) => runningSet.has(checkId)),
  };

  const scheduler: Scheduler = {
    syncAll: vi.fn(async () => undefined),
    upsertJob: vi.fn(),
    removeJob: vi.fn(),
    triggerCheck: vi.fn(async (checkId: string, trigger: RunTrigger, opts?: { noCache?: boolean }) => {
      const run = await runs.createRun({ checkId, trigger, noCache: opts?.noCache });
      return { runId: run.id, done: Promise.resolve(run) };
    }),
    getNextRun: vi.fn(() => new Date('2026-12-25T16:00:00.000Z')),
    stopAll: vi.fn(),
  };

  const versions = { appVersion: '0.1.0', e2eVersion: '0.26.1' };

  return {
    config,
    checks,
    runs,
    scheduler,
    executor,
    versions,
    checksStore,
    runsStore,
    runningSet,
  };
}

async function loginAndGetCookie(
  app: ReturnType<typeof createApp>,
  password = 'super-secret-admin-password',
): Promise<string> {
  const res = await app.request('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  return setCookie!.split(';')[0];
}

describe('server', () => {
  let tempDataDir: string;

  beforeEach(async () => {
    tempDataDir = await mkdtemp(join(tmpdir(), 'e2e-monitor-server-test-'));
  });

  afterEach(async () => {
    await rm(tempDataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('GET /health', () => {
    it('is public, returns versions and ai, and never leaks API keys', async () => {
      const prevKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-secret-value-never-leak';
      try {
        const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
        const app = createApp(deps);

        const res = await app.request('/health');
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain('sk-secret-value-never-leak');

        const body = JSON.parse(text);
        expect(body).toEqual({
          ok: true,
          appVersion: '0.1.0',
          e2eVersion: '0.26.1',
          ai: { provider: 'openai', model: 'gpt-6-luna' },
        });
      } finally {
        if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevKey;
      }
    });

    it('returns ai: null when no AI provider is configured', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir, ai: null }));
      const app = createApp(deps);

      const res = await app.request('/health');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        appVersion: '0.1.0',
        e2eVersion: '0.26.1',
        ai: null,
      });
    });
  });

  describe('authentication', () => {
    it('rejects unauthenticated API requests with 401 and redirects UI to /login', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);

      const apiRes = await app.request('/api/checks');
      expect(apiRes.status).toBe(401);

      const uiRes = await app.request('/');
      expect(uiRes.status).toBe(302);
      expect(uiRes.headers.get('location')).toBe('/login');
    });

    it('renders <h1>Sign in</h1> on GET /login', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);

      const res = await app.request('/login');
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<h1>Sign in</h1>');
    });

    it('returns 401 on wrong password and sets HttpOnly cookie on right password', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);

      const badRes = await app.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      expect(badRes.status).toBe(401);
      expect(badRes.headers.get('set-cookie')).toBeNull();

      const goodRes = await app.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-admin-password' }),
      });
      expect(goodRes.status).toBe(200);
      const setCookie = goodRes.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('e2em_session=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Path=/');
      expect(setCookie).not.toContain('Secure');

      const httpsRes = await app.request('https://monitor.example.com/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-admin-password' }),
      });
      expect(httpsRes.status).toBe(200);
      expect(httpsRes.headers.get('set-cookie')).toContain('Secure');
    });

    it('invalidates existing session cookies when ADMIN_PASSWORD changes', async () => {
      const deps1 = makeFakeDeps(makeConfig({ dataDir: tempDataDir, adminPassword: 'password-1' }));
      const app1 = createApp(deps1);
      const cookie = await loginAndGetCookie(app1, 'password-1');

      const okRes = await app1.request('/api/checks', { headers: { Cookie: cookie } });
      expect(okRes.status).toBe(200);

      const deps2 = makeFakeDeps(makeConfig({ dataDir: tempDataDir, adminPassword: 'password-2' }));
      const app2 = createApp(deps2);
      const rejectedRes = await app2.request('/api/checks', { headers: { Cookie: cookie } });
      expect(rejectedRes.status).toBe(401);
    });

    it('clears the session cookie on POST /logout', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const res = await app.request('/logout', {
        method: 'POST',
        headers: { Cookie: cookie, Accept: 'application/json' },
      });
      expect(res.status).toBe(200);
      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('e2em_session=;');
      expect(setCookie).toContain('Max-Age=0');
    });
  });

  describe('AI disabled mode (config.ai === null)', () => {
    it('rejects steps-mode check creation with 400 and shows banner on dashboard', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir, ai: null }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const createRes = await app.request('/api/checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'AI Check',
          targetUrl: 'https://example.com',
          mode: 'steps',
          steps: [{ type: 'assert', text: 'page loads' }],
          cron: '*/5 * * * *',
        }),
      });
      expect(createRes.status).toBe(400);
      const body = (await createRes.json()) as { error: string };
      expect(body.error).toBe(AI_REQUIRED_ERROR);

      const dashRes = await app.request('/', { headers: { Cookie: cookie } });
      expect(dashRes.status).toBe(200);
      const html = await dashRes.text();
      expect(html).toContain(AI_OFF_BANNER);
      expect(html).toContain('AI: not configured');

      const newCheckRes = await app.request('/checks/new', { headers: { Cookie: cookie } });
      expect(newCheckRes.status).toBe(200);
      const newHtml = await newCheckRes.text();
      expect(newHtml).toContain(AI_OFF_BANNER);
      expect(newHtml).toMatch(/value="steps"[^>]*disabled/);
      expect(newHtml).toMatch(/value="script"[^>]*checked/);
      expect(newHtml).toContain('@e2e-dev/web');
      expect(newHtml).toContain('app.open');
      expect(newHtml).toContain('screen.getByRole');
    });

    it('allows editing metadata on an existing steps check while still rejecting switching a script check to steps', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir, ai: null }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const stepsCheck = await deps.checks.createCheck({
        name: 'Existing AI Check',
        targetUrl: 'https://example.com',
        mode: 'steps',
        steps: [{ type: 'assert', text: 'Heading visible' }],
        script: '',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });

      const patchExistingRes = await app.request(`/api/checks/${stepsCheck.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Paused AI Check', enabled: false, mode: 'steps' }),
      });
      expect(patchExistingRes.status).toBe(200);
      const patched = (await patchExistingRes.json()) as Check;
      expect(patched.name).toBe('Paused AI Check');
      expect(patched.enabled).toBe(false);
      expect(patched.mode).toBe('steps');

      const scriptCheck = await deps.checks.createCheck({
        name: 'Script Check',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: 'test("ok", async () => {});',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });

      const switchToStepsRes = await app.request(`/api/checks/${scriptCheck.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ mode: 'steps' }),
      });
      expect(switchToStepsRes.status).toBe(400);
      expect(await switchToStepsRes.json()).toEqual({ error: AI_REQUIRED_ERROR });
    });
  });

  describe('Checks CRUD API & Scheduler integration', () => {
    it('creates, updates, and deletes checks while syncing scheduler', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const createRes = await app.request('/api/checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Homepage',
          targetUrl: 'https://example.com',
          mode: 'script',
          script: 'test("ok", async () => {});',
          cron: '*/5 * * * *',
          enabled: true,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as Check;
      expect(created.name).toBe('Homepage');
      expect(deps.scheduler.upsertJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: created.id, name: 'Homepage' }),
      );

      const patchRes = await app.request(`/api/checks/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Homepage Updated', cron: '*/10 * * * *' }),
      });
      expect(patchRes.status).toBe(200);
      const updated = (await patchRes.json()) as Check;
      expect(updated.name).toBe('Homepage Updated');
      expect(deps.scheduler.upsertJob).toHaveBeenCalledWith(
        expect.objectContaining({ id: created.id, name: 'Homepage Updated', cron: '*/10 * * * *' }),
      );

      const deleteRes = await app.request(`/api/checks/${created.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      expect(deleteRes.status).toBe(200);
      expect(deps.scheduler.removeJob).toHaveBeenCalledWith(created.id);
    });

    it('cleans up check and run volume directories on DELETE /api/checks/:id', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const check = await deps.checks.createCheck({
        name: 'Cleanup Check',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: 'test("ok", async () => {});',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });
      const run1 = await deps.runs.createRun({ checkId: check.id, trigger: 'manual' });
      const run2 = await deps.runs.createRun({ checkId: check.id, trigger: 'schedule' });

      const checkDir = join(tempDataDir, 'checks', check.id);
      const runDir1 = join(tempDataDir, 'runs', run1.id);
      const runDir2 = join(tempDataDir, 'runs', run2.id);
      const unrelatedRunDir = join(tempDataDir, 'runs', 'other-run');
      await mkdir(checkDir, { recursive: true });
      await mkdir(runDir1, { recursive: true });
      await mkdir(runDir2, { recursive: true });
      await mkdir(unrelatedRunDir, { recursive: true });
      await writeFile(join(checkDir, 'check.e2e.ts'), 'x');
      await writeFile(join(runDir1, 'shot.png'), 'x');
      await writeFile(join(runDir2, 'shot.png'), 'x');
      await writeFile(join(unrelatedRunDir, 'shot.png'), 'x');

      const res = await app.request(`/api/checks/${check.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      expect(res.status).toBe(200);
      expect(deps.runs.listRunIdsForCheck).toHaveBeenCalledWith(check.id);

      await expect(access(checkDir)).rejects.toThrow();
      await expect(access(runDir1)).rejects.toThrow();
      await expect(access(runDir2)).rejects.toThrow();
      await expect(access(unrelatedRunDir)).resolves.toBeUndefined();
    });

    it('rejects invalid cron expressions with 400', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const res = await app.request('/api/checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Bad Cron',
          targetUrl: 'https://example.com',
          mode: 'script',
          script: 'test("ok", async () => {});',
          cron: 'not a valid cron',
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('Manual run & webhook trigger', () => {
    it('returns 202 on manual run and 409 when check is already running', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const check = await deps.checks.createCheck({
        name: 'Run Test',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: 'test("ok", async () => {});',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });

      const okRes = await app.request(`/api/checks/${check.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ noCache: true }),
      });
      expect(okRes.status).toBe(202);
      const okBody = (await okRes.json()) as { runId: string };
      expect(okBody.runId).toBeTruthy();
      expect(deps.scheduler.triggerCheck).toHaveBeenCalledWith(check.id, 'manual', { noCache: true });

      deps.runningSet.add(check.id);
      const conflictRes = await app.request(`/api/checks/${check.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({}),
      });
      expect(conflictRes.status).toBe(409);
    });

    it('handles public webhook trigger: 404 for bad token, 202 for valid token', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);

      const check = await deps.checks.createCheck({
        name: 'Webhook Test',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: 'test("ok", async () => {});',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });

      const badRes = await app.request('/api/trigger/unknown-token', { method: 'POST' });
      expect(badRes.status).toBe(404);

      const goodRes = await app.request(`/api/trigger/${check.webhookToken}`, { method: 'POST' });
      expect(goodRes.status).toBe(202);
      const body = (await goodRes.json()) as { runId: string };
      expect(body.runId).toBeTruthy();
      expect(deps.scheduler.triggerCheck).toHaveBeenCalledWith(check.id, 'webhook', {
        noCache: false,
      });
    });

    it('catches background done promise rejections without unhandled rejections', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.mocked(deps.scheduler.triggerCheck).mockImplementationOnce(async () => ({
        runId: 'run-fail-bg',
        done: Promise.reject(new Error('db write failed')),
      }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const check = await deps.checks.createCheck({
        name: 'BG Reject Test',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: 'test("ok", async () => {});',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });

      const res = await app.request(`/api/checks/${check.id}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 10));
      expect(consoleError).toHaveBeenCalled();
    });
  });

  describe('Artifact streaming & path traversal protection (Review Focus #4)', () => {
    it('streams valid artifacts and rejects traversal attempts with 403', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const runDir = join(tempDataDir, 'runs', 'run-42');
      await mkdir(join(runDir, 'nested'), { recursive: true });
      await writeFile(join(runDir, 'screenshot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await writeFile(join(runDir, 'nested', 'trace.json'), '{"ok":true}');

      // Outside file + symlink escape target
      const secretFile = join(tempDataDir, 'secret.txt');
      await writeFile(secretFile, 'top-secret');
      await symlink(secretFile, join(runDir, 'escape-link.txt'));

      const pngRes = await app.request('/api/runs/run-42/artifacts/screenshot.png', {
        headers: { Cookie: cookie },
      });
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toBe('image/png');
      expect(pngRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
      const pngBuf = Buffer.from(await pngRes.arrayBuffer());
      expect(pngBuf).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const nestedRes = await app.request('/api/runs/run-42/artifacts/nested/trace.json', {
        headers: { Cookie: cookie },
      });
      expect(nestedRes.status).toBe(200);
      expect(nestedRes.headers.get('content-type')).toContain('application/json');
      expect(await nestedRes.text()).toBe('{"ok":true}');

      // Missing file inside runDir -> 404
      const missingRes = await app.request('/api/runs/run-42/artifacts/does-not-exist.png', {
        headers: { Cookie: cookie },
      });
      expect(missingRes.status).toBe(404);

      // Percent-encoded traversal -> 403
      const encodedTraversal = await app.request(
        '/api/runs/run-42/artifacts/%2e%2e%2f%2e%2e%2fetc/passwd',
        { headers: { Cookie: cookie } },
      );
      expect(encodedTraversal.status).toBe(403);

      // Mixed literal dots + encoded slash -> 403
      const mixedTraversal = await app.request(
        '/api/runs/run-42/artifacts/..%2f..%2fetc/passwd',
        { headers: { Cookie: cookie } },
      );
      expect(mixedTraversal.status).toBe(403);

      // Nested encoded traversal -> 403
      const subTraversal = await app.request(
        '/api/runs/run-42/artifacts/nested/%2e%2e%2f%2e%2e%2fsecret.txt',
        { headers: { Cookie: cookie } },
      );
      expect(subTraversal.status).toBe(403);

      // Direct path-resolver check for literal ../../etc/passwd and bad runId
      expect(resolveArtifactPath(tempDataDir, 'run-42', '../../etc/passwd')).toEqual({ ok: false });
      expect(resolveArtifactPath(tempDataDir, 'run-42', '%2e%2e%2fetc/passwd')).toEqual({ ok: false });
      expect(resolveArtifactPath(tempDataDir, '../escape', 'screenshot.png')).toEqual({ ok: false });

      // Symlink escaping runDir -> 403
      const symlinkRes = await app.request('/api/runs/run-42/artifacts/escape-link.txt', {
        headers: { Cookie: cookie },
      });
      expect(symlinkRes.status).toBe(403);
    });
  });

  describe('UI pages & footer', () => {
    it('renders footer with versions and AI info, escapes HTML, and displays run details', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const check = await deps.checks.createCheck({
        name: '<script>alert(1)</script> Prod',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: 'test("ok", async () => {});',
        cron: '*/5 * * * *',
        enabled: true,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });

      const run = await deps.runs.createRun({ checkId: check.id, trigger: 'manual' });
      await deps.runs.finishRun(run.id, {
        status: 'passed',
        durationMs: 1234,
        errorMessage: null,
        reportJson: { passed: 1 },
        artifacts: ['shot.png', 'trace.json'],
      });

      const dashRes = await app.request('/', { headers: { Cookie: cookie } });
      expect(dashRes.status).toBe(200);
      const dashHtml = await dashRes.text();
      expect(dashHtml).toContain('0.1.0');
      expect(dashHtml).toContain('0.26.1');
      expect(dashHtml).toContain('AI: openai · gpt-6-luna');
      expect(dashHtml).not.toContain('<script>alert(1)</script>');
      expect(dashHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

      const checkRes = await app.request(`/checks/${check.id}`, { headers: { Cookie: cookie } });
      expect(checkRes.status).toBe(200);
      const checkHtml = await checkRes.text();
      expect(checkHtml).toContain(`/api/trigger/${check.webhookToken}`);
      expect(checkHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Prod');

      const runRes = await app.request(`/runs/${run.id}`, { headers: { Cookie: cookie } });
      expect(runRes.status).toBe(200);
      const runHtml = await runRes.text();
      expect(runHtml).toContain('1.23s');
      expect(runHtml).toContain(`/api/runs/${run.id}/artifacts/shot.png`);
      expect(runHtml).toContain('&quot;passed&quot;: 1');
      expect(runHtml).not.toContain('http-equiv="refresh"');
    });

    it('shows Create Example Check button on empty dashboard and auto-refreshes running run pages', async () => {
      const deps = makeFakeDeps(makeConfig({ dataDir: tempDataDir }));
      const app = createApp(deps);
      const cookie = await loginAndGetCookie(app);

      const emptyDashRes = await app.request('/', { headers: { Cookie: cookie } });
      expect(emptyDashRes.status).toBe(200);
      const emptyDashHtml = await emptyDashRes.text();
      expect(emptyDashHtml).toContain('Create Example Check');

      const check = await deps.checks.createCheck({
        name: 'Running check',
        targetUrl: 'https://example.com',
        mode: 'script',
        steps: [],
        script: "import { test } from '@e2e-dev/web';",
        cron: '0 * * * *',
        enabled: false,
        alertWebhookUrl: null,
        alertOnRecovery: true,
      });
      const runningRun = await deps.runs.createRun({
        checkId: check.id,
        trigger: 'manual',
        noCache: false,
      });

      const runningRes = await app.request(`/runs/${runningRun.id}`, {
        headers: { Cookie: cookie },
      });
      expect(runningRes.status).toBe(200);
      const runningHtml = await runningRes.text();
      expect(runningHtml).toContain('<meta http-equiv="refresh" content="3" />');
      expect(runningHtml).toContain('Auto-refreshing every 3s');
    });
  });
});
