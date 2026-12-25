import { Hono } from 'hono';
import type { AppConfig } from '../config.js';
import type { ChecksRepo } from '../db/checks.js';
import type { RunsRepo } from '../db/runs.js';
import type { Executor } from '../runner/executor.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import {
  clearSessionCookie,
  requireAuth,
  setSessionCookie,
  verifyPassword,
} from './auth.js';
import { createApiRoutes, registerPublicApiRoutes } from './routes/api.js';
import { createUiRoutes, renderLoginPage } from './routes/ui.js';

export interface AppDeps {
  config: AppConfig;
  checks: ChecksRepo;
  runs: RunsRepo;
  scheduler: Scheduler;
  executor: Pick<Executor, 'isCheckRunning'>;
  versions: { appVersion: string; e2eVersion: string };
}

function wantsJson(req: Request): boolean {
  const contentType = req.headers.get('content-type') ?? '';
  const accept = req.headers.get('accept') ?? '';
  return contentType.includes('application/json') || accept.includes('application/json');
}

/**
 * Builds the Hono HTTP application with auth, public health/webhook endpoints,
 * REST API, artifact streaming, and server-rendered dashboard UI.
 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  // Public health endpoint
  app.get('/health', (c) =>
    c.json({
      ok: true,
      appVersion: deps.versions.appVersion,
      e2eVersion: deps.versions.e2eVersion,
      ai: deps.config.ai
        ? { provider: deps.config.ai.provider, model: deps.config.ai.model }
        : null,
    }),
  );

  // Public auth endpoints
  app.get('/login', (c) => c.html(renderLoginPage()));

  app.post('/login', async (c) => {
    const isJson = wantsJson(c.req.raw);
    let password = '';

    if (c.req.header('content-type')?.includes('application/json')) {
      try {
        const body = (await c.req.json()) as { password?: unknown };
        password = typeof body.password === 'string' ? body.password : '';
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
    } else {
      const form = await c.req.parseBody();
      password = typeof form.password === 'string' ? form.password : '';
    }

    if (!verifyPassword(password, deps.config.adminPassword)) {
      if (isJson) {
        return c.json({ error: 'Invalid password' }, 401);
      }
      return c.html(renderLoginPage('Invalid password'), 401);
    }

    setSessionCookie(c, deps.config.adminPassword);
    if (isJson) {
      return c.json({ ok: true }, 200);
    }
    return c.redirect('/', 303);
  });

  app.post('/logout', (c) => {
    clearSessionCookie(c);
    if (wantsJson(c.req.raw)) {
      return c.json({ ok: true }, 200);
    }
    return c.redirect('/login', 303);
  });

  // Public webhook trigger endpoint
  registerPublicApiRoutes(app, deps);

  // Everything else requires an authenticated admin session
  app.use('*', requireAuth(deps.config.adminPassword));

  app.route('/api', createApiRoutes(deps));
  app.route('/', createUiRoutes(deps));

  return app;
}
