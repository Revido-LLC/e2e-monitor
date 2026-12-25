import type { Pool } from 'pg';

const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS checks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  target_url TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('steps', 'script')),
  steps_json TEXT NOT NULL,
  script TEXT NOT NULL,
  cron TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  webhook_token TEXT UNIQUE NOT NULL,
  alert_webhook_url TEXT,
  alert_on_recovery BOOLEAN NOT NULL DEFAULT true,
  last_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  check_id TEXT NOT NULL REFERENCES checks(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'webhook')),
  status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed', 'timeout', 'skipped')),
  no_cache BOOLEAN NOT NULL DEFAULT false,
  duration_ms INTEGER,
  error_message TEXT,
  report_json JSONB,
  artifacts_json JSONB NOT NULL DEFAULT '[]',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS runs_check_id_started_at_idx
  ON runs (check_id, started_at DESC);
`;

/**
 * Runs idempotent schema migrations against PostgreSQL.
 */
export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_SQL);
}
