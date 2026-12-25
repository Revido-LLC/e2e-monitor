import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SendAlertParams, SendAlertResult } from '../src/alerts/notifier.js';
import type { Check } from '../src/db/checks.js';
import type { CreateRunInput, FinishRunInput, Run, RunStatus } from '../src/db/runs.js';
import type { ExecutionResult, Executor } from '../src/runner/executor.js';
import { createScheduler } from '../src/scheduler/scheduler.js';

function makeCheck(overrides: Partial<Check> = {}): Check {
  return {
    id: 'chk-1',
    name: 'Homepage Check',
    targetUrl: 'https://example.com',
    mode: 'steps',
    steps: [{ type: 'assert', text: 'Heading is visible' }],
    script: '',
    cron: '*/5 * * * *',
    enabled: true,
    webhookToken: 'tok-1',
    alertWebhookUrl: 'https://alerts.example.com/hook',
    alertOnRecovery: true,
    lastStatus: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeExecutionResult(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    status: 'passed',
    durationMs: 420,
    errorMessage: null,
    reportJson: { ok: true },
    artifacts: ['trace.zip'],
    stdout: 'ok',
    stderr: '',
    ...overrides,
  };
}

function createFakes(initialChecks: Check[] = []) {
  const checksMap = new Map<string, Check>(initialChecks.map((c) => [c.id, { ...c }]));
  const runsMap = new Map<string, Run>();
  const callLog: string[] = [];
  let runSeq = 0;

  const checks = {
    listChecks: vi.fn(async () => {
      callLog.push('checks.listChecks');
      return [...checksMap.values()];
    }),
    getCheck: vi.fn(async (id: string) => {
      callLog.push(`checks.getCheck:${id}`);
      const c = checksMap.get(id);
      return c ? { ...c } : null;
    }),
    updateCheckLastStatus: vi.fn(async (id: string, status: RunStatus) => {
      callLog.push(`checks.updateCheckLastStatus:${id}:${status}`);
      const existing = checksMap.get(id);
      if (existing) {
        existing.lastStatus = status;
      }
    }),
  };

  const runs = {
    createRun: vi.fn(async (input: CreateRunInput): Promise<Run> => {
      const id = `run-${++runSeq}`;
      callLog.push(`runs.createRun:${input.checkId}:${input.trigger}:${id}`);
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
      runsMap.set(id, run);
      return { ...run };
    }),
    finishRun: vi.fn(async (id: string, input: FinishRunInput): Promise<Run> => {
      callLog.push(`runs.finishRun:${id}:${input.status}`);
      const existing = runsMap.get(id);
      if (!existing) {
        throw new Error(`Run not found: ${id}`);
      }
      const updated: Run = {
        ...existing,
        status: input.status,
        durationMs: input.durationMs,
        errorMessage: input.errorMessage,
        reportJson: input.reportJson,
        artifacts: [...input.artifacts],
        finishedAt: new Date(),
      };
      runsMap.set(id, updated);
      return { ...updated };
    }),
    pruneOldRuns: vi.fn(async (checkId: string, keepCount: number): Promise<string[]> => {
      callLog.push(`runs.pruneOldRuns:${checkId}:${keepCount}`);
      return [];
    }),
  };

  const executor: Executor = {
    executeCheck: vi.fn(async (check: Check, runId: string) => {
      callLog.push(`executor.executeCheck:${check.id}:${runId}`);
      return makeExecutionResult();
    }),
    isCheckRunning: vi.fn(() => false),
  };

  const sendAlert = vi.fn(async (params: SendAlertParams): Promise<SendAlertResult> => {
    callLog.push(
      `sendAlert:${params.runId}:${String(params.previousStatus)}->${params.newStatus}`,
    );
    return { sent: false, reason: 'no_alertable_transition' };
  });

  return {
    checksMap,
    runsMap,
    callLog,
    checks,
    runs,
    executor,
    sendAlert,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('createScheduler', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('syncAll schedules only enabled checks and prunes stale jobs on re-sync', async () => {
    const enabledCheck = makeCheck({ id: 'chk-enabled', enabled: true, cron: '*/5 * * * *' });
    const disabledCheck = makeCheck({ id: 'chk-disabled', enabled: false, cron: '*/5 * * * *' });
    const fakes = createFakes([enabledCheck, disabledCheck]);

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });
    cleanups.push(() => scheduler.stopAll());

    await scheduler.syncAll();

    expect(scheduler.getNextRun('chk-enabled')).toBeInstanceOf(Date);
    expect(scheduler.getNextRun('chk-disabled')).toBeNull();
    expect(scheduler.getNextRun('chk-missing')).toBeNull();

    // Remove enabledCheck from DB and re-sync
    fakes.checksMap.delete('chk-enabled');
    await scheduler.syncAll();

    expect(scheduler.getNextRun('chk-enabled')).toBeNull();
  });

  it('upsertJob replaces on cron change, keeps unchanged, and removes when disabled', () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:01:00.000Z') });
    const fakes = createFakes();
    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });
    cleanups.push(() => scheduler.stopAll());

    const check = makeCheck({ id: 'chk-1', cron: '0 * * * *', enabled: true });
    scheduler.upsertJob(check);
    const firstNextRun = scheduler.getNextRun('chk-1');
    expect(firstNextRun).toBeInstanceOf(Date);

    // Same cron keeps schedule
    scheduler.upsertJob({ ...check, name: 'Renamed' });
    expect(scheduler.getNextRun('chk-1')?.getTime()).toBe(firstNextRun?.getTime());

    // Changed cron replaces job with new schedule
    scheduler.upsertJob({ ...check, cron: '*/5 * * * *' });
    const updatedNextRun = scheduler.getNextRun('chk-1');
    expect(updatedNextRun).toBeInstanceOf(Date);
    expect(updatedNextRun?.getTime()).not.toBe(firstNextRun?.getTime());

    // Disabled removes job
    scheduler.upsertJob({ ...check, cron: '*/5 * * * *', enabled: false });
    expect(scheduler.getNextRun('chk-1')).toBeNull();

    // removeJob is safe even if not present
    scheduler.removeJob('chk-1');
    scheduler.removeJob('nonexistent');
  });

  it('stopAll stops every scheduled job', async () => {
    const c1 = makeCheck({ id: 'chk-1', cron: '*/5 * * * *', enabled: true });
    const c2 = makeCheck({ id: 'chk-2', cron: '*/10 * * * *', enabled: true });
    const fakes = createFakes([c1, c2]);

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });

    await scheduler.syncAll();
    expect(scheduler.getNextRun('chk-1')).toBeInstanceOf(Date);
    expect(scheduler.getNextRun('chk-2')).toBeInstanceOf(Date);

    scheduler.stopAll();
    expect(scheduler.getNextRun('chk-1')).toBeNull();
    expect(scheduler.getNextRun('chk-2')).toBeNull();
  });

  it('triggerCheck rejects when check is not found', async () => {
    const fakes = createFakes();
    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });

    await expect(scheduler.triggerCheck('missing-id', 'manual')).rejects.toThrow(
      'Check not found: missing-id',
    );
    expect(fakes.runs.createRun).not.toHaveBeenCalled();
  });

  it('triggerCheck resolves { runId, done } before execution completes and calls collaborators in order', async () => {
    const check = makeCheck({ id: 'chk-1', lastStatus: 'passed' });
    const fakes = createFakes([check]);

    let resolveExec!: (result: ExecutionResult) => void;
    vi.mocked(fakes.executor.executeCheck).mockImplementation(
      (c, runId) =>
        new Promise<ExecutionResult>((resolve) => {
          fakes.callLog.push(`executor.executeCheck:${c.id}:${runId}`);
          resolveExec = resolve;
        }),
    );

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 25,
      appBaseUrl: 'https://monitor.example.com',
    });

    const { runId, done } = await scheduler.triggerCheck('chk-1', 'manual', { noCache: true });

    expect(runId).toBe('run-1');
    expect(fakes.runs.createRun).toHaveBeenCalledWith({
      checkId: 'chk-1',
      trigger: 'manual',
      noCache: true,
    });
    // Execution started, finishRun has NOT happened yet
    expect(fakes.runs.finishRun).not.toHaveBeenCalled();

    resolveExec(
      makeExecutionResult({
        status: 'failed',
        durationMs: 1234,
        errorMessage: 'Assertion failed',
        reportJson: { failed: true },
        artifacts: ['screenshot.png'],
      }),
    );

    const finishedRun = await done;
    expect(finishedRun.status).toBe('failed');
    expect(finishedRun.durationMs).toBe(1234);
    expect(finishedRun.errorMessage).toBe('Assertion failed');

    expect(fakes.callLog).toEqual([
      'checks.getCheck:chk-1',
      'runs.createRun:chk-1:manual:run-1',
      'executor.executeCheck:chk-1:run-1',
      'runs.finishRun:run-1:failed',
      'checks.updateCheckLastStatus:chk-1:failed',
      'sendAlert:run-1:passed->failed',
      'runs.pruneOldRuns:chk-1:25',
    ]);

    expect(fakes.sendAlert).toHaveBeenCalledWith({
      check: expect.objectContaining({ id: 'chk-1', lastStatus: 'passed' }),
      runId: 'run-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1234,
      errorMessage: 'Assertion failed',
      appBaseUrl: 'https://monitor.example.com',
    });
    expect(fakes.checksMap.get('chk-1')?.lastStatus).toBe('failed');
  });

  it('triggerCheck leaves lastStatus untouched when execution is skipped', async () => {
    const check = makeCheck({ id: 'chk-1', lastStatus: 'passed' });
    const fakes = createFakes([check]);

    vi.mocked(fakes.executor.executeCheck).mockResolvedValue(
      makeExecutionResult({
        status: 'skipped',
        durationMs: 0,
        errorMessage: 'Check is already running',
        artifacts: [],
        reportJson: null,
      }),
    );

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });

    const { done } = await scheduler.triggerCheck('chk-1', 'schedule');
    const finished = await done;

    expect(finished.status).toBe('skipped');
    expect(fakes.checks.updateCheckLastStatus).not.toHaveBeenCalled();
    expect(fakes.checksMap.get('chk-1')?.lastStatus).toBe('passed');
    expect(fakes.runs.pruneOldRuns).toHaveBeenCalledWith('chk-1', 50);
  });

  it('swallows sendAlert errors and deletes pruned run artifact directories', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'e2e-sched-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const prunedDir1 = join(dataDir, 'runs', 'old-run-1');
    const prunedDir2 = join(dataDir, 'runs', 'old-run-2');
    const keptDir = join(dataDir, 'runs', 'run-1');
    await mkdir(prunedDir1, { recursive: true });
    await mkdir(prunedDir2, { recursive: true });
    await mkdir(keptDir, { recursive: true });
    await writeFile(join(prunedDir1, 'trace.zip'), 'old1');
    await writeFile(join(prunedDir2, 'trace.zip'), 'old2');
    await writeFile(join(keptDir, 'trace.zip'), 'keep');

    const check = makeCheck({ id: 'chk-1', lastStatus: 'passed' });
    const fakes = createFakes([check]);

    vi.mocked(fakes.executor.executeCheck).mockResolvedValue(
      makeExecutionResult({ status: 'failed', errorMessage: 'boom' }),
    );
    vi.mocked(fakes.sendAlert).mockRejectedValue(new Error('network exploded'));
    vi.mocked(fakes.runs.pruneOldRuns).mockResolvedValue(['old-run-1', 'old-run-2', 'missing-dir']);

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir,
      maxRunsPerCheck: 1,
    });

    const { done } = await scheduler.triggerCheck('chk-1', 'webhook');
    const finished = await done;

    expect(finished.status).toBe('failed');
    expect(await exists(prunedDir1)).toBe(false);
    expect(await exists(prunedDir2)).toBe(false);
    expect(await exists(keptDir)).toBe(true);
  });

  it('catches unexpected executor throws, finishes run as failed, updates lastStatus, and settles done cleanly', async () => {
    const check = makeCheck({ id: 'chk-1', lastStatus: 'passed' });
    const fakes = createFakes([check]);

    vi.mocked(fakes.executor.executeCheck).mockRejectedValue(new Error('Unexpected crash'));

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 10,
    });

    const { runId, done } = await scheduler.triggerCheck('chk-1', 'manual');
    const finished = await done;

    expect(finished.id).toBe(runId);
    expect(finished.status).toBe('failed');
    expect(finished.errorMessage).toBe('Unexpected crash');
    expect(fakes.checks.updateCheckLastStatus).toHaveBeenCalledWith('chk-1', 'failed');
    expect(fakes.sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        runId,
        previousStatus: 'passed',
        newStatus: 'failed',
        errorMessage: 'Unexpected crash',
      }),
    );
    expect(fakes.runs.pruneOldRuns).toHaveBeenCalledWith('chk-1', 10);
  });

  it('cron ticks trigger scheduled runs with protect: true preventing overlap', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00.100Z') });

    const check = makeCheck({
      id: 'chk-cron',
      cron: '* * * * * *',
      enabled: true,
    });
    const fakes = createFakes([check]);

    let resolveFirstRun!: (result: ExecutionResult) => void;
    let execCount = 0;
    vi.mocked(fakes.executor.executeCheck).mockImplementation(() => {
      execCount++;
      if (execCount === 1) {
        return new Promise<ExecutionResult>((resolve) => {
          resolveFirstRun = resolve;
        });
      }
      return Promise.resolve(makeExecutionResult());
    });

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });
    cleanups.push(() => scheduler.stopAll());

    await scheduler.syncAll();

    // Advance 1s to fire the first tick (00:00:01)
    await vi.advanceTimersByTimeAsync(1000);
    expect(fakes.runs.createRun).toHaveBeenCalledTimes(1);
    expect(fakes.runs.createRun).toHaveBeenLastCalledWith({
      checkId: 'chk-cron',
      trigger: 'schedule',
      noCache: false,
    });

    // Advance another 1s while first run is still in-flight: protect: true should block second tick
    await vi.advanceTimersByTimeAsync(1000);
    expect(fakes.runs.createRun).toHaveBeenCalledTimes(1);

    // Finish first run, then advance 1s for the next tick
    resolveFirstRun(makeExecutionResult());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fakes.runs.createRun).toHaveBeenCalledTimes(2);
  });

  it('cron callback catches errors when a scheduled check is missing from DB', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00.100Z') });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => consoleErrorSpy.mockRestore());

    const check = makeCheck({
      id: 'chk-deleted',
      cron: '* * * * * *',
      enabled: true,
    });
    const fakes = createFakes([check]);

    const scheduler = createScheduler({
      checks: fakes.checks,
      runs: fakes.runs,
      executor: fakes.executor,
      sendAlert: fakes.sendAlert,
      dataDir: '/tmp/unused',
      maxRunsPerCheck: 50,
    });
    cleanups.push(() => scheduler.stopAll());

    await scheduler.syncAll();
    fakes.checksMap.delete('chk-deleted');

    await vi.advanceTimersByTimeAsync(1000);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Scheduled run failed for check chk-deleted:',
      expect.any(Error),
    );
  });
});
