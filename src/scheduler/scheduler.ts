import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Cron } from 'croner';
import type { SendAlertParams, SendAlertResult } from '../alerts/notifier.js';
import type { Check, ChecksRepo } from '../db/checks.js';
import type { Run, RunsRepo, RunTrigger } from '../db/runs.js';
import type { ExecutionResult, Executor } from '../runner/executor.js';

export interface SchedulerDeps {
  checks: Pick<ChecksRepo, 'listChecks' | 'getCheck' | 'updateCheckLastStatus'>;
  runs: Pick<RunsRepo, 'createRun' | 'finishRun' | 'pruneOldRuns'>;
  executor: Pick<Executor, 'executeCheck' | 'isCheckRunning'>;
  sendAlert: (params: SendAlertParams) => Promise<SendAlertResult>;
  dataDir: string;
  maxRunsPerCheck: number;
  appBaseUrl?: string;
}

export interface TriggerCheckResult {
  runId: string;
  done: Promise<Run>;
}

export interface Scheduler {
  syncAll(): Promise<void>;
  upsertJob(check: Check): void;
  removeJob(checkId: string): void;
  triggerCheck(
    checkId: string,
    trigger: RunTrigger,
    opts?: { noCache?: boolean },
  ): Promise<TriggerCheckResult>;
  getNextRun(checkId: string): Date | null;
  stopAll(): void;
}

interface ScheduledJob {
  job: Cron;
  cron: string;
}

/**
 * Creates a cron scheduler and run orchestrator for synthetic checks.
 */
export function createScheduler(deps: SchedulerDeps): Scheduler {
  const jobs = new Map<string, ScheduledJob>();

  async function executeAndFinalize(
    check: Check,
    run: Run,
    opts?: { noCache?: boolean },
  ): Promise<Run> {
    let result: ExecutionResult;
    try {
      result = await deps.executor.executeCheck(check, run.id, opts);
    } catch (error) {
      result = {
        status: 'failed',
        durationMs: Math.max(0, Date.now() - run.startedAt.getTime()),
        errorMessage: error instanceof Error ? error.message : String(error),
        reportJson: null,
        artifacts: [],
        stdout: '',
        stderr: '',
      };
    }

    const finishedRun = await deps.runs.finishRun(run.id, {
      status: result.status,
      durationMs: result.durationMs,
      errorMessage: result.errorMessage,
      reportJson: result.reportJson,
      artifacts: result.artifacts,
    });

    if (result.status !== 'skipped') {
      await deps.checks.updateCheckLastStatus(check.id, result.status);
    }

    try {
      await deps.sendAlert({
        check,
        runId: run.id,
        previousStatus: check.lastStatus,
        newStatus: result.status,
        durationMs: result.durationMs,
        errorMessage: result.errorMessage,
        appBaseUrl: deps.appBaseUrl,
      });
    } catch {
      // Alert delivery failures must never fail run orchestration.
    }

    try {
      const prunedIds = await deps.runs.pruneOldRuns(check.id, deps.maxRunsPerCheck);
      await Promise.all(
        prunedIds.map((prunedId) =>
          rm(join(deps.dataDir, 'runs', prunedId), { recursive: true, force: true }),
        ),
      );
    } catch (error) {
      console.error(`Failed to prune old runs for check ${check.id}:`, error);
    }

    return finishedRun;
  }

  async function triggerCheck(
    checkId: string,
    trigger: RunTrigger,
    opts?: { noCache?: boolean },
  ): Promise<TriggerCheckResult> {
    const check = await deps.checks.getCheck(checkId);
    if (!check) {
      throw new Error(`Check not found: ${checkId}`);
    }

    const run = await deps.runs.createRun({
      checkId: check.id,
      trigger,
      noCache: opts?.noCache ?? false,
    });

    const done = executeAndFinalize(check, run, opts);
    return { runId: run.id, done };
  }

  function removeJob(checkId: string): void {
    const existing = jobs.get(checkId);
    if (!existing) {
      return;
    }
    existing.job.stop();
    jobs.delete(checkId);
  }

  function upsertJob(check: Check): void {
    if (!check.enabled) {
      removeJob(check.id);
      return;
    }

    const existing = jobs.get(check.id);
    if (existing && existing.cron === check.cron && !existing.job.isStopped()) {
      return;
    }

    if (existing) {
      existing.job.stop();
      jobs.delete(check.id);
    }

    const job = new Cron(
      check.cron,
      { protect: true },
      () =>
        triggerCheck(check.id, 'schedule')
          .then(({ done }) => done)
          .then(
            () => undefined,
            (error) => {
              console.error(`Scheduled run failed for check ${check.id}:`, error);
            },
          ),
    );

    jobs.set(check.id, { job, cron: check.cron });
  }

  async function syncAll(): Promise<void> {
    const allChecks = await deps.checks.listChecks();
    const activeIds = new Set<string>();

    for (const check of allChecks) {
      if (check.enabled) {
        activeIds.add(check.id);
      }
      upsertJob(check);
    }

    for (const existingId of [...jobs.keys()]) {
      if (!activeIds.has(existingId)) {
        removeJob(existingId);
      }
    }
  }

  function getNextRun(checkId: string): Date | null {
    const existing = jobs.get(checkId);
    return existing ? existing.job.nextRun() : null;
  }

  function stopAll(): void {
    for (const entry of jobs.values()) {
      entry.job.stop();
    }
    jobs.clear();
  }

  return {
    syncAll,
    upsertJob,
    removeJob,
    triggerCheck,
    getNextRun,
    stopAll,
  };
}
