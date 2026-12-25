import { createReadStream } from 'node:fs';
import { realpath, rm, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { Cron } from 'croner';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDeps } from '../app.js';

export const AI_REQUIRED_ERROR =
  'AI steps need an API key — set OPENROUTER_API_KEY, AI_GATEWAY_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, XAI_API_KEY, or OPENAI_COMPATIBLE_BASE_URL in Railway Variables';

const httpUrlSchema = z
  .string()
  .trim()
  .refine(
    (val) => {
      try {
        const parsed = new URL(val);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'Must be a valid http(s) URL' },
  );

const checkStepSchema = z.object({
  type: z.enum(['act', 'assert']),
  text: z.string().trim().min(1),
});

const optionalWebhookUrlSchema = z
  .union([z.null(), z.literal(''), httpUrlSchema])
  .transform((val) => (val === '' ? null : val));

const createCheckSchema = z.object({
  name: z.string().trim().min(1),
  targetUrl: httpUrlSchema,
  mode: z.enum(['steps', 'script']).default('steps'),
  steps: z.array(checkStepSchema).default([]),
  script: z.string().default(''),
  cron: z.string().trim().min(1),
  enabled: z.boolean().default(true),
  alertWebhookUrl: optionalWebhookUrlSchema.optional().default(null),
  alertOnRecovery: z.boolean().default(true),
});

const updateCheckSchema = z.object({
  name: z.string().trim().min(1).optional(),
  targetUrl: httpUrlSchema.optional(),
  mode: z.enum(['steps', 'script']).optional(),
  steps: z.array(checkStepSchema).optional(),
  script: z.string().optional(),
  cron: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  alertWebhookUrl: optionalWebhookUrlSchema.optional(),
  alertOnRecovery: z.boolean().optional(),
});

const runOptionsSchema = z.object({
  noCache: z.boolean().optional(),
});

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.zip': 'application/zip',
};

function validateCron(expr: string): string | null {
  try {
    const job = new Cron(expr, { paused: true });
    job.stop();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid cron expression';
  }
}

async function parseOptionalJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text.trim()) {
    return {};
  }
  return JSON.parse(text);
}

/**
 * Safely resolves an artifact path within `${dataDir}/runs/${runId}/`.
 * Rejects path traversal attempts (including encoded `..`, null bytes, backslashes, or bad runId).
 */
export function resolveArtifactPath(
  dataDir: string,
  runId: string,
  rawArtifactPath: string,
): { ok: true; baseDir: string; resolved: string } | { ok: false } {
  if (
    !runId ||
    runId.includes('/') ||
    runId.includes('\\') ||
    runId.includes('..') ||
    runId.includes('\0')
  ) {
    return { ok: false };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawArtifactPath);
  } catch {
    return { ok: false };
  }

  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) {
    return { ok: false };
  }

  const baseDir = resolve(dataDir, 'runs', runId);
  const resolved = resolve(baseDir, decoded);

  if (!resolved.startsWith(baseDir + sep)) {
    return { ok: false };
  }

  return { ok: true, baseDir, resolved };
}

/**
 * Registers the public webhook trigger endpoint: `POST /api/trigger/:webhookToken`.
 */
export function registerPublicApiRoutes(app: Hono, deps: AppDeps): void {
  app.post('/api/trigger/:webhookToken', async (c) => {
    const webhookToken = c.req.param('webhookToken');
    const check = await deps.checks.getCheckByWebhookToken(webhookToken);
    if (!check) {
      return c.json({ error: 'Unknown webhook token' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await parseOptionalJson(c.req.raw);
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = runOptionsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid request body', details: parsed.error.issues }, 400);
    }

    const { runId, done } = await deps.scheduler.triggerCheck(check.id, 'webhook', {
      noCache: parsed.data.noCache ?? false,
    });
    done.catch((err) => {
      console.error(`Background webhook run ${runId} failed:`, err);
    });

    return c.json({ runId }, 202);
  });
}

/**
 * Creates the authenticated REST API router mounted under `/api`.
 */
export function createApiRoutes(deps: AppDeps): Hono {
  const api = new Hono();

  api.get('/checks', async (c) => {
    const allChecks = await deps.checks.listChecks();
    const enriched = allChecks.map((check) => ({
      ...check,
      nextRun: deps.scheduler.getNextRun(check.id)?.toISOString() ?? null,
    }));
    return c.json(enriched);
  });

  api.get('/checks/:id', async (c) => {
    const check = await deps.checks.getCheck(c.req.param('id'));
    if (!check) {
      return c.json({ error: 'Check not found' }, 404);
    }
    return c.json({
      ...check,
      nextRun: deps.scheduler.getNextRun(check.id)?.toISOString() ?? null,
    });
  });

  api.post('/checks', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = createCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.issues }, 400);
    }

    const cronError = validateCron(parsed.data.cron);
    if (cronError !== null) {
      return c.json({ error: `Invalid cron expression: ${cronError}` }, 400);
    }

    if (parsed.data.mode === 'steps' && deps.config.ai === null) {
      return c.json({ error: AI_REQUIRED_ERROR }, 400);
    }

    const created = await deps.checks.createCheck(parsed.data);
    deps.scheduler.upsertJob(created);
    return c.json(created, 201);
  });

  api.patch('/checks/:id', async (c) => {
    const id = c.req.param('id');
    const existing = await deps.checks.getCheck(id);
    if (!existing) {
      return c.json({ error: 'Check not found' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = updateCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.issues }, 400);
    }

    if (parsed.data.cron !== undefined) {
      const cronError = validateCron(parsed.data.cron);
      if (cronError !== null) {
        return c.json({ error: `Invalid cron expression: ${cronError}` }, 400);
      }
    }

    if (parsed.data.mode === 'steps' && deps.config.ai === null && existing.mode !== 'steps') {
      return c.json({ error: AI_REQUIRED_ERROR }, 400);
    }

    const updated = await deps.checks.updateCheck(id, parsed.data);
    if (!updated) {
      return c.json({ error: 'Check not found' }, 404);
    }

    deps.scheduler.upsertJob(updated);
    return c.json(updated, 200);
  });

  api.delete('/checks/:id', async (c) => {
    const id = c.req.param('id');
    const runIds = await deps.runs.listRunIdsForCheck(id);
    const deleted = await deps.checks.deleteCheck(id);
    if (!deleted) {
      return c.json({ error: 'Check not found' }, 404);
    }
    deps.scheduler.removeJob(id);

    const dirsToRemove = [
      resolve(deps.config.dataDir, 'checks', id),
      ...runIds.map((runId) => resolve(deps.config.dataDir, 'runs', runId)),
    ];
    await Promise.all(
      dirsToRemove.map((dir) =>
        rm(dir, { recursive: true, force: true }).catch((err) => {
          console.error(`Failed to clean up directory ${dir}:`, err);
        }),
      ),
    );

    return c.json({ ok: true }, 200);
  });

  api.post('/checks/:id/run', async (c) => {
    const id = c.req.param('id');
    const check = await deps.checks.getCheck(id);
    if (!check) {
      return c.json({ error: 'Check not found' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await parseOptionalJson(c.req.raw);
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = runOptionsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'Invalid request body', details: parsed.error.issues }, 400);
    }

    if (deps.executor.isCheckRunning(id)) {
      return c.json({ error: 'Check is already running' }, 409);
    }

    const { runId, done } = await deps.scheduler.triggerCheck(id, 'manual', {
      noCache: parsed.data.noCache ?? false,
    });
    done.catch((err) => {
      console.error(`Background manual run ${runId} failed:`, err);
    });

    return c.json({ runId }, 202);
  });

  api.get('/checks/:id/runs', async (c) => {
    const id = c.req.param('id');
    const check = await deps.checks.getCheck(id);
    if (!check) {
      return c.json({ error: 'Check not found' }, 404);
    }

    const rawLimit = c.req.query('limit');
    let limit = 50;
    if (rawLimit !== undefined) {
      const parsedLimit = Number(rawLimit);
      if (Number.isInteger(parsedLimit) && parsedLimit >= 1) {
        limit = Math.min(parsedLimit, 200);
      }
    }

    const runList = await deps.runs.listRunsForCheck(id, limit);
    return c.json(runList);
  });

  api.get('/runs/:runId', async (c) => {
    const run = await deps.runs.getRun(c.req.param('runId'));
    if (!run) {
      return c.json({ error: 'Run not found' }, 404);
    }
    return c.json(run);
  });

  api.get('/runs/:runId/artifacts/*', async (c) => {
    const runId = c.req.param('runId');
    const pathname = new URL(c.req.url).pathname;
    const match = /^\/api\/runs\/[^/]+\/artifacts\/(.*)$/.exec(pathname);
    if (!match) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const pathCheck = resolveArtifactPath(deps.config.dataDir, runId, match[1]);
    if (!pathCheck.ok) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    let realBase: string;
    let realTarget: string;
    try {
      realBase = await realpath(pathCheck.baseDir);
      realTarget = await realpath(pathCheck.resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return c.json({ error: 'Artifact not found' }, 404);
      }
      return c.json({ error: 'Forbidden' }, 403);
    }

    if (!realTarget.startsWith(realBase + sep)) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const targetStat = await stat(realTarget);
    if (!targetStat.isFile()) {
      return c.json({ error: 'Artifact not found' }, 404);
    }

    const contentType = CONTENT_TYPES[extname(realTarget).toLowerCase()] ?? 'application/octet-stream';
    const webStream = Readable.toWeb(createReadStream(realTarget)) as ReadableStream;

    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(targetStat.size),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      },
    });
  });

  return api;
}
