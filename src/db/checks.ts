import { randomBytes, randomUUID } from 'node:crypto';
import type { Queryable, RunStatus } from './runs.js';

export type { RunStatus } from './runs.js';

export interface CheckStep {
  type: 'act' | 'assert';
  text: string;
}

export interface Check {
  id: string;
  name: string;
  targetUrl: string;
  mode: 'steps' | 'script';
  steps: CheckStep[];
  script: string;
  cron: string;
  enabled: boolean;
  webhookToken: string;
  alertWebhookUrl: string | null;
  alertOnRecovery: boolean;
  lastStatus: RunStatus | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CreateCheckInput = Omit<
  Check,
  'id' | 'webhookToken' | 'lastStatus' | 'createdAt' | 'updatedAt'
>;

export type UpdateCheckInput = Partial<CreateCheckInput>;

interface CheckRow {
  id: string;
  name: string;
  target_url: string;
  mode: 'steps' | 'script';
  steps_json: string | CheckStep[];
  script: string;
  cron: string;
  enabled: boolean;
  webhook_token: string;
  alert_webhook_url: string | null;
  alert_on_recovery: boolean;
  last_status: RunStatus | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const CHECK_COLUMNS =
  'id, name, target_url, mode, steps_json, script, cron, enabled, webhook_token, alert_webhook_url, alert_on_recovery, last_status, created_at, updated_at';

const UPDATE_FIELDS: ReadonlyArray<{
  key: keyof CreateCheckInput;
  column: string;
  serialize?: (value: unknown) => unknown;
}> = [
  { key: 'name', column: 'name' },
  { key: 'targetUrl', column: 'target_url' },
  { key: 'mode', column: 'mode' },
  {
    key: 'steps',
    column: 'steps_json',
    serialize: (value) => JSON.stringify(value),
  },
  { key: 'script', column: 'script' },
  { key: 'cron', column: 'cron' },
  { key: 'enabled', column: 'enabled' },
  { key: 'alertWebhookUrl', column: 'alert_webhook_url' },
  { key: 'alertOnRecovery', column: 'alert_on_recovery' },
];

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function parseSteps(raw: string | CheckStep[]): CheckStep[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as CheckStep[]) : [];
}

function mapCheckRow(row: CheckRow): Check {
  return {
    id: row.id,
    name: row.name,
    targetUrl: row.target_url,
    mode: row.mode,
    steps: parseSteps(row.steps_json),
    script: row.script,
    cron: row.cron,
    enabled: row.enabled,
    webhookToken: row.webhook_token,
    alertWebhookUrl: row.alert_webhook_url,
    alertOnRecovery: row.alert_on_recovery,
    lastStatus: row.last_status,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/**
 * Creates a repository for managing synthetic monitor checks in PostgreSQL.
 */
export function createChecksRepo(pool: Queryable) {
  return {
    async listChecks(): Promise<Check[]> {
      const result = await pool.query<CheckRow>(
        `SELECT ${CHECK_COLUMNS}
         FROM checks
         ORDER BY created_at ASC`,
      );
      return result.rows.map(mapCheckRow);
    },

    async getCheck(id: string): Promise<Check | null> {
      const result = await pool.query<CheckRow>(
        `SELECT ${CHECK_COLUMNS}
         FROM checks
         WHERE id = $1`,
        [id],
      );
      return result.rows[0] ? mapCheckRow(result.rows[0]) : null;
    },

    async getCheckByWebhookToken(token: string): Promise<Check | null> {
      const result = await pool.query<CheckRow>(
        `SELECT ${CHECK_COLUMNS}
         FROM checks
         WHERE webhook_token = $1`,
        [token],
      );
      return result.rows[0] ? mapCheckRow(result.rows[0]) : null;
    },

    async createCheck(input: CreateCheckInput): Promise<Check> {
      const id = randomUUID();
      const webhookToken = randomBytes(24).toString('base64url');
      const result = await pool.query<CheckRow>(
        `INSERT INTO checks (
           id, name, target_url, mode, steps_json, script, cron,
           enabled, webhook_token, alert_webhook_url, alert_on_recovery
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING ${CHECK_COLUMNS}`,
        [
          id,
          input.name,
          input.targetUrl,
          input.mode,
          JSON.stringify(input.steps),
          input.script,
          input.cron,
          input.enabled,
          webhookToken,
          input.alertWebhookUrl,
          input.alertOnRecovery,
        ],
      );
      return mapCheckRow(result.rows[0]);
    },

    async updateCheck(id: string, input: UpdateCheckInput): Promise<Check | null> {
      const sets: string[] = [];
      const params: unknown[] = [];

      for (const field of UPDATE_FIELDS) {
        const value = input[field.key];
        if (value !== undefined) {
          params.push(field.serialize ? field.serialize(value) : value);
          sets.push(`${field.column} = $${params.length}`);
        }
      }

      sets.push('updated_at = now()');
      params.push(id);

      const result = await pool.query<CheckRow>(
        `UPDATE checks SET ${sets.join(', ')}
         WHERE id = $${params.length}
         RETURNING ${CHECK_COLUMNS}`,
        params,
      );
      return result.rows[0] ? mapCheckRow(result.rows[0]) : null;
    },

    async deleteCheck(id: string): Promise<boolean> {
      const result = await pool.query(
        `DELETE FROM checks WHERE id = $1`,
        [id],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async updateCheckLastStatus(id: string, status: RunStatus): Promise<void> {
      await pool.query(
        `UPDATE checks SET last_status = $1 WHERE id = $2`,
        [status, id],
      );
    },
  };
}

export type ChecksRepo = ReturnType<typeof createChecksRepo>;
