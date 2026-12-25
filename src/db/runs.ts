import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export type Queryable = Pick<Pool, 'query'>;

export type RunStatus = 'running' | 'passed' | 'failed' | 'timeout' | 'skipped';

export type RunTrigger = 'schedule' | 'manual' | 'webhook';

export interface Run {
  id: string;
  checkId: string;
  trigger: RunTrigger;
  status: RunStatus;
  noCache: boolean;
  durationMs: number | null;
  errorMessage: string | null;
  reportJson: unknown | null;
  artifacts: string[];
  startedAt: Date;
  finishedAt: Date | null;
}

export interface CreateRunInput {
  checkId: string;
  trigger: RunTrigger;
  noCache?: boolean;
}

export interface FinishRunInput {
  status: RunStatus;
  durationMs: number | null;
  errorMessage: string | null;
  reportJson: unknown | null;
  artifacts: string[];
}

interface RunRow {
  id: string;
  check_id: string;
  trigger: RunTrigger;
  status: RunStatus;
  no_cache: boolean;
  duration_ms: number | null;
  error_message: string | null;
  report_json: unknown | null;
  artifacts_json: unknown;
  started_at: Date | string;
  finished_at: Date | string | null;
}

const RUN_COLUMNS =
  'id, check_id, trigger, status, no_cache, duration_ms, error_message, report_json, artifacts_json, started_at, finished_at';

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function parseArtifacts(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string') {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  }
  return [];
}

function mapRunRow(row: RunRow): Run {
  return {
    id: row.id,
    checkId: row.check_id,
    trigger: row.trigger,
    status: row.status,
    noCache: row.no_cache,
    durationMs: row.duration_ms,
    errorMessage: row.error_message,
    reportJson: row.report_json ?? null,
    artifacts: parseArtifacts(row.artifacts_json),
    startedAt: toDate(row.started_at),
    finishedAt: row.finished_at === null ? null : toDate(row.finished_at),
  };
}

/**
 * Creates a repository for managing synthetic check run records in PostgreSQL.
 */
export function createRunsRepo(pool: Queryable) {
  return {
    async createRun(input: CreateRunInput): Promise<Run> {
      const id = randomUUID();
      const result = await pool.query<RunRow>(
        `INSERT INTO runs (id, check_id, trigger, status, no_cache)
         VALUES ($1, $2, $3, 'running', $4)
         RETURNING ${RUN_COLUMNS}`,
        [id, input.checkId, input.trigger, input.noCache ?? false],
      );
      return mapRunRow(result.rows[0]);
    },

    async finishRun(id: string, input: FinishRunInput): Promise<Run> {
      const serializedReport =
        input.reportJson === null || input.reportJson === undefined
          ? null
          : JSON.stringify(input.reportJson);
      const serializedArtifacts = JSON.stringify(input.artifacts);

      const result = await pool.query<RunRow>(
        `UPDATE runs
         SET status = $1,
             duration_ms = $2,
             error_message = $3,
             report_json = $4,
             artifacts_json = $5,
             finished_at = now()
         WHERE id = $6
         RETURNING ${RUN_COLUMNS}`,
        [
          input.status,
          input.durationMs,
          input.errorMessage,
          serializedReport,
          serializedArtifacts,
          id,
        ],
      );

      const row = result.rows[0];
      if (!row) {
        throw new Error(`Run not found: ${id}`);
      }
      return mapRunRow(row);
    },

    async listRunsForCheck(checkId: string, limit = 50): Promise<Run[]> {
      const result = await pool.query<RunRow>(
        `SELECT ${RUN_COLUMNS}
         FROM runs
         WHERE check_id = $1
         ORDER BY started_at DESC
         LIMIT $2`,
        [checkId, limit],
      );
      return result.rows.map(mapRunRow);
    },

    async listRunIdsForCheck(checkId: string): Promise<string[]> {
      const result = await pool.query<{ id: string }>(
        `SELECT id
         FROM runs
         WHERE check_id = $1`,
        [checkId],
      );
      return result.rows.map((row) => row.id);
    },

    async getRun(id: string): Promise<Run | null> {
      const result = await pool.query<RunRow>(
        `SELECT ${RUN_COLUMNS}
         FROM runs
         WHERE id = $1`,
        [id],
      );
      return result.rows[0] ? mapRunRow(result.rows[0]) : null;
    },

    async pruneOldRuns(checkId: string, keepCount: number): Promise<string[]> {
      const safeKeepCount = Math.max(0, Math.floor(keepCount));
      const result = await pool.query<{ id: string }>(
        `DELETE FROM runs
         WHERE id IN (
           SELECT id
           FROM runs
           WHERE check_id = $1
           ORDER BY started_at DESC, id DESC
           OFFSET $2
         )
         RETURNING id`,
        [checkId, safeKeepCount],
      );
      return result.rows.map((row) => row.id);
    },

    async failInterruptedRuns(): Promise<number> {
      const result = await pool.query(
        `UPDATE runs
         SET status = 'failed',
             error_message = 'interrupted by restart',
             finished_at = now()
         WHERE status = 'running'`,
      );
      return result.rowCount ?? 0;
    },
  };
}

export type RunsRepo = ReturnType<typeof createRunsRepo>;
