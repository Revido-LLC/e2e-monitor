import { serve } from '@hono/node-server';
import { sendAlert } from './alerts/notifier.js';
import { loadConfig } from './config.js';
import { createChecksRepo } from './db/checks.js';
import { createPool } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createRunsRepo } from './db/runs.js';
import { createExecutor } from './runner/executor.js';
import { createScheduler } from './scheduler/scheduler.js';
import { createApp } from './server/app.js';
import { getVersions } from './version.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const versions = getVersions();
  const pool = createPool(config.databaseUrl);

  await runMigrations(pool);

  const checks = createChecksRepo(pool);
  const runs = createRunsRepo(pool);

  const interrupted = await runs.failInterruptedRuns();
  if (interrupted > 0) {
    console.log(`Marked ${interrupted} interrupted run(s) as failed.`);
  }

  const executor = createExecutor({
    dataDir: config.dataDir,
    ai: config.ai,
    runTimeoutMs: config.runTimeoutMs,
    maxConcurrentRuns: config.maxConcurrentRuns,
  });

  const scheduler = createScheduler({
    checks,
    runs,
    executor,
    sendAlert,
    dataDir: config.dataDir,
    maxRunsPerCheck: config.maxRunsPerCheck,
    appBaseUrl: config.appBaseUrl,
  });

  await scheduler.syncAll();

  const app = createApp({
    config,
    checks,
    runs,
    scheduler,
    executor,
    versions,
  });

  const server = serve(
    {
      fetch: app.fetch,
      hostname: '0.0.0.0',
      port: config.port,
    },
    (info) => {
      console.log(
        `e2e Monitor v${versions.appVersion} (e2e v${versions.e2eVersion}) listening on http://0.0.0.0:${info.port}`,
      );
    },
  );

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    scheduler.stopAll();
    const forceTimer = setTimeout(() => {
      console.error('Shutdown timed out after 10s, forcing exit.');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    server.close(() => {
      pool
        .end()
        .then(
          () => process.exit(0),
          (err) => {
            console.error('Error closing database pool:', err);
            process.exit(1);
          },
        );
    });
    (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
