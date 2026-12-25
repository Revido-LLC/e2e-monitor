import { describe, expect, it } from 'vitest';
import { createChecksRepo, type CheckStep } from '../src/db/checks.js';
import { createRunsRepo } from '../src/db/runs.js';

interface RecordedQuery {
  text: string;
  params: unknown[] | undefined;
}

interface CannedResult {
  rows: Record<string, unknown>[];
  rowCount?: number;
}

function createFakePool(
  responder: (text: string, params: unknown[] | undefined) => CannedResult,
) {
  const queries: RecordedQuery[] = [];
  const pool = {
    queries,
    async query(text: string, params?: unknown[]) {
      queries.push({ text, params });
      const res = responder(text, params);
      return {
        rows: res.rows,
        rowCount: res.rowCount ?? res.rows.length,
      };
    },
  };
  return pool;
}

const sampleSteps: CheckStep[] = [
  { type: 'act', text: 'Click login' },
  { type: 'assert', text: 'Dashboard is visible' },
];

function makeCheckRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'check-1',
    name: 'Login flow',
    target_url: 'https://example.com',
    mode: 'steps',
    steps_json: JSON.stringify(sampleSteps),
    script: '',
    cron: '*/5 * * * *',
    enabled: true,
    webhook_token: 'a'.repeat(32),
    alert_webhook_url: null,
    alert_on_recovery: true,
    last_status: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:05:00Z'),
    ...overrides,
  };
}

function makeRunRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'run-1',
    check_id: 'check-1',
    trigger: 'schedule',
    status: 'running',
    no_cache: false,
    duration_ms: null,
    error_message: null,
    report_json: null,
    artifacts_json: [],
    started_at: new Date('2026-01-01T00:00:00Z'),
    finished_at: null,
    ...overrides,
  };
}

describe('createChecksRepo', () => {
  it('listChecks maps snake_case rows to camelCase Check objects', async () => {
    const row = makeCheckRow({
      alert_webhook_url: 'https://hooks.example.com/1',
      last_status: 'passed',
    });
    const pool = createFakePool(() => ({ rows: [row] }));
    const repo = createChecksRepo(pool as never);

    const checks = await repo.listChecks();

    expect(checks).toEqual([
      {
        id: 'check-1',
        name: 'Login flow',
        targetUrl: 'https://example.com',
        mode: 'steps',
        steps: sampleSteps,
        script: '',
        cron: '*/5 * * * *',
        enabled: true,
        webhookToken: 'a'.repeat(32),
        alertWebhookUrl: 'https://hooks.example.com/1',
        alertOnRecovery: true,
        lastStatus: 'passed',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:05:00Z'),
      },
    ]);
    expect(pool.queries).toHaveLength(1);
    expect(pool.queries[0].text).toMatch(/FROM checks/i);
  });

  it('getCheck returns mapped check or null when missing', async () => {
    const pool = createFakePool((_text, params) =>
      params?.[0] === 'check-1' ? { rows: [makeCheckRow()] } : { rows: [] },
    );
    const repo = createChecksRepo(pool as never);

    expect(await repo.getCheck('check-1')).toMatchObject({ id: 'check-1', name: 'Login flow' });
    expect(await repo.getCheck('missing')).toBeNull();
  });

  it('getCheckByWebhookToken queries by webhook_token and returns check or null', async () => {
    const token = 'tok_123';
    const pool = createFakePool((_text, params) =>
      params?.[0] === token ? { rows: [makeCheckRow({ webhook_token: token })] } : { rows: [] },
    );
    const repo = createChecksRepo(pool as never);

    const found = await repo.getCheckByWebhookToken(token);
    expect(found?.webhookToken).toBe(token);
    expect(pool.queries[0].text).toMatch(/WHERE webhook_token = \$1/i);
    expect(await repo.getCheckByWebhookToken('wrong')).toBeNull();
  });

  it('createCheck generates a UUID id and a 32-char webhookToken', async () => {
    const pool = createFakePool((_text, params) => ({
      rows: [
        makeCheckRow({
          id: params?.[0],
          name: params?.[1],
          target_url: params?.[2],
          mode: params?.[3],
          steps_json: params?.[4],
          script: params?.[5],
          cron: params?.[6],
          enabled: params?.[7],
          webhook_token: params?.[8],
          alert_webhook_url: params?.[9],
          alert_on_recovery: params?.[10],
        }),
      ],
    }));
    const repo = createChecksRepo(pool as never);

    const created = await repo.createCheck({
      name: 'Checkout',
      targetUrl: 'https://shop.example.com',
      mode: 'steps',
      steps: sampleSteps,
      script: '',
      cron: '0 * * * *',
      enabled: true,
      alertWebhookUrl: null,
      alertOnRecovery: false,
    });

    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(created.webhookToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(created.steps).toEqual(sampleSteps);
    expect(created.alertOnRecovery).toBe(false);
    expect(pool.queries[0].text).toMatch(/INSERT INTO checks/i);
  });

  it('updateCheck only sets provided fields and bumps updated_at', async () => {
    const pool = createFakePool((_text, params) => ({
      rows: [
        makeCheckRow({
          name: params?.[0],
          alert_webhook_url: params?.[1],
        }),
      ],
    }));
    const repo = createChecksRepo(pool as never);

    const updated = await repo.updateCheck('check-1', {
      name: 'Renamed',
      alertWebhookUrl: null,
    });

    expect(updated?.name).toBe('Renamed');
    expect(updated?.alertWebhookUrl).toBeNull();
    const [{ text, params }] = pool.queries;
    expect(text).toMatch(/UPDATE checks SET/i);
    expect(text).toMatch(/\bname = \$1\b/i);
    expect(text).toMatch(/\balert_webhook_url = \$2\b/i);
    expect(text).toMatch(/\bupdated_at = now\(\)/i);
    expect(text).not.toMatch(/\btarget_url\s*=/i);
    expect(text).not.toMatch(/\bcron\s*=/i);
    expect(params).toEqual(['Renamed', null, 'check-1']);
  });

  it('updateCheck with empty object still bumps updated_at', async () => {
    const pool = createFakePool(() => ({ rows: [makeCheckRow()] }));
    const repo = createChecksRepo(pool as never);

    const updated = await repo.updateCheck('check-1', {});

    expect(updated?.id).toBe('check-1');
    expect(pool.queries[0].text).toMatch(/SET updated_at = now\(\)/i);
    expect(pool.queries[0].params).toEqual(['check-1']);
  });

  it('updateCheck returns null when check does not exist', async () => {
    const pool = createFakePool(() => ({ rows: [] }));
    const repo = createChecksRepo(pool as never);

    expect(await repo.updateCheck('missing', { enabled: false })).toBeNull();
  });

  it('deleteCheck returns true when a row is deleted and false otherwise', async () => {
    const pool = createFakePool((_text, params) => ({
      rows: [],
      rowCount: params?.[0] === 'check-1' ? 1 : 0,
    }));
    const repo = createChecksRepo(pool as never);

    expect(await repo.deleteCheck('check-1')).toBe(true);
    expect(await repo.deleteCheck('missing')).toBe(false);
  });

  it('updateCheckLastStatus updates last_status for the check', async () => {
    const pool = createFakePool(() => ({ rows: [], rowCount: 1 }));
    const repo = createChecksRepo(pool as never);

    await repo.updateCheckLastStatus('check-1', 'failed');

    expect(pool.queries[0].text).toMatch(/UPDATE checks SET last_status = \$1/i);
    expect(pool.queries[0].params).toEqual(['failed', 'check-1']);
  });
});

describe('createRunsRepo', () => {
  it('createRun inserts a running row with generated id and maps fields', async () => {
    const pool = createFakePool((_text, params) => ({
      rows: [
        makeRunRow({
          id: params?.[0],
          check_id: params?.[1],
          trigger: params?.[2],
          no_cache: params?.[3],
        }),
      ],
    }));
    const repo = createRunsRepo(pool as never);

    const run = await repo.createRun({
      checkId: 'check-1',
      trigger: 'manual',
      noCache: true,
    });

    expect(run.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(run.checkId).toBe('check-1');
    expect(run.trigger).toBe('manual');
    expect(run.status).toBe('running');
    expect(run.noCache).toBe(true);
    expect(run.artifacts).toEqual([]);
    expect(run.finishedAt).toBeNull();
  });

  it('finishRun sets status, metrics, artifacts, and finished_at', async () => {
    const finishedAt = new Date('2026-01-01T00:01:00Z');
    const report = { ok: true, steps: 2 };
    const artifacts = ['trace.zip', 'screenshot.png'];
    const pool = createFakePool(() => ({
      rows: [
        makeRunRow({
          status: 'passed',
          duration_ms: 1234,
          error_message: null,
          report_json: report,
          artifacts_json: artifacts,
          finished_at: finishedAt,
        }),
      ],
    }));
    const repo = createRunsRepo(pool as never);

    const finished = await repo.finishRun('run-1', {
      status: 'passed',
      durationMs: 1234,
      errorMessage: null,
      reportJson: report,
      artifacts,
    });

    expect(finished.status).toBe('passed');
    expect(finished.durationMs).toBe(1234);
    expect(finished.reportJson).toEqual(report);
    expect(finished.artifacts).toEqual(artifacts);
    expect(finished.finishedAt).toEqual(finishedAt);
    expect(pool.queries[0].text).toMatch(/finished_at = now\(\)/i);
    expect(pool.queries[0].params).toEqual([
      'passed',
      1234,
      null,
      JSON.stringify(report),
      JSON.stringify(artifacts),
      'run-1',
    ]);
  });

  it('finishRun throws if the run does not exist', async () => {
    const pool = createFakePool(() => ({ rows: [] }));
    const repo = createRunsRepo(pool as never);

    await expect(
      repo.finishRun('missing', {
        status: 'failed',
        durationMs: 10,
        errorMessage: 'boom',
        reportJson: null,
        artifacts: [],
      }),
    ).rejects.toThrow(/Run not found: missing/);
  });

  it('listRunsForCheck orders by started_at DESC and defaults limit to 50', async () => {
    const pool = createFakePool(() => ({ rows: [makeRunRow()] }));
    const repo = createRunsRepo(pool as never);

    const runs = await repo.listRunsForCheck('check-1');
    expect(runs).toHaveLength(1);
    expect(pool.queries[0].text).toMatch(/ORDER BY started_at DESC\s+LIMIT \$2/i);
    expect(pool.queries[0].params).toEqual(['check-1', 50]);

    await repo.listRunsForCheck('check-1', 10);
    expect(pool.queries[1].params).toEqual(['check-1', 10]);
  });

  it('listRunIdsForCheck returns all run IDs for a check', async () => {
    const pool = createFakePool(() => ({
      rows: [{ id: 'run-1' }, { id: 'run-2' }],
    }));
    const repo = createRunsRepo(pool as never);

    const ids = await repo.listRunIdsForCheck('check-1');

    expect(ids).toEqual(['run-1', 'run-2']);
    expect(pool.queries[0].text).toMatch(/SELECT id\s+FROM runs\s+WHERE check_id = \$1/i);
    expect(pool.queries[0].params).toEqual(['check-1']);
  });

  it('getRun returns mapped run or null', async () => {
    const pool = createFakePool((_text, params) =>
      params?.[0] === 'run-1' ? { rows: [makeRunRow()] } : { rows: [] },
    );
    const repo = createRunsRepo(pool as never);

    expect(await repo.getRun('run-1')).toMatchObject({ id: 'run-1', checkId: 'check-1' });
    expect(await repo.getRun('missing')).toBeNull();
  });

  it('pruneOldRuns(id, 50) returns deleted run IDs', async () => {
    const pool = createFakePool(() => ({
      rows: [{ id: 'run-old-1' }, { id: 'run-old-2' }],
    }));
    const repo = createRunsRepo(pool as never);

    const deleted = await repo.pruneOldRuns('check-1', 50);

    expect(deleted).toEqual(['run-old-1', 'run-old-2']);
    expect(pool.queries[0].text).toMatch(/DELETE FROM runs/i);
    expect(pool.queries[0].text).toMatch(/ORDER BY started_at DESC, id DESC/i);
    expect(pool.queries[0].text).toMatch(/OFFSET \$2/i);
    expect(pool.queries[0].text).toMatch(/RETURNING id/i);
    expect(pool.queries[0].params).toEqual(['check-1', 50]);
  });

  it('failInterruptedRuns updates running rows to failed with interrupted by restart', async () => {
    const pool = createFakePool(() => ({ rows: [], rowCount: 3 }));
    const repo = createRunsRepo(pool as never);

    const count = await repo.failInterruptedRuns();

    expect(count).toBe(3);
    expect(pool.queries[0].text).toMatch(/UPDATE runs/i);
    expect(pool.queries[0].text).toMatch(/SET status = 'failed'/i);
    expect(pool.queries[0].text).toMatch(/error_message = 'interrupted by restart'/i);
    expect(pool.queries[0].text).toMatch(/WHERE status = 'running'/i);
  });
});
