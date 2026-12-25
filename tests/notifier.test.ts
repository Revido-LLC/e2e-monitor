import { describe, expect, it, vi } from 'vitest';
import { sendAlert } from '../src/alerts/notifier.js';
import type { Check } from '../src/db/checks.js';

function makeCheck(overrides: Partial<Check> = {}): Check {
  return {
    id: 'chk-1',
    name: 'Login Flow',
    targetUrl: 'https://example.com/login',
    mode: 'steps',
    steps: [{ type: 'act', text: 'Click sign in' }],
    script: '',
    cron: '*/5 * * * *',
    enabled: true,
    webhookToken: 'tok-123',
    alertWebhookUrl: 'https://alerts.example.com/webhook',
    alertOnRecovery: true,
    lastStatus: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeMockFetch(status = 200): {
  fetchFn: typeof fetch;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(null, { status });
  }) as unknown as typeof fetch;

  return { fetchFn, calls };
}

describe('sendAlert', () => {
  it('skips when check has no alertWebhookUrl', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const result = await sendAlert({
      check: makeCheck({ alertWebhookUrl: null }),
      runId: 'run-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1200,
      errorMessage: 'Assertion failed',
      fetchFn,
    });

    expect(result.sent).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('skips when alertWebhookUrl is whitespace only', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const result = await sendAlert({
      check: makeCheck({ alertWebhookUrl: '   ' }),
      runId: 'run-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1200,
      errorMessage: 'Assertion failed',
      fetchFn,
    });

    expect(result.sent).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('skips on passed -> passed, null -> passed, and skipped status', async () => {
    const { fetchFn, calls } = makeMockFetch();

    const r1 = await sendAlert({
      check: makeCheck(),
      runId: 'run-1',
      previousStatus: 'passed',
      newStatus: 'passed',
      durationMs: 500,
      errorMessage: null,
      fetchFn,
    });
    const r2 = await sendAlert({
      check: makeCheck(),
      runId: 'run-2',
      previousStatus: null,
      newStatus: 'passed',
      durationMs: 500,
      errorMessage: null,
      fetchFn,
    });
    const r3 = await sendAlert({
      check: makeCheck(),
      runId: 'run-3',
      previousStatus: 'passed',
      newStatus: 'skipped',
      durationMs: 0,
      errorMessage: null,
      fetchFn,
    });
    const r4 = await sendAlert({
      check: makeCheck(),
      runId: 'run-4',
      previousStatus: 'failed',
      newStatus: 'skipped',
      durationMs: 0,
      errorMessage: null,
      fetchFn,
    });

    expect(r1.sent).toBe(false);
    expect(r2.sent).toBe(false);
    expect(r3.sent).toBe(false);
    expect(r4.sent).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('skips repeat failures (failed -> failed, failed -> timeout, timeout -> failed)', async () => {
    const { fetchFn, calls } = makeMockFetch();

    const r1 = await sendAlert({
      check: makeCheck(),
      runId: 'run-1',
      previousStatus: 'failed',
      newStatus: 'failed',
      durationMs: 1000,
      errorMessage: 'Still failing',
      fetchFn,
    });
    const r2 = await sendAlert({
      check: makeCheck(),
      runId: 'run-2',
      previousStatus: 'failed',
      newStatus: 'timeout',
      durationMs: 120000,
      errorMessage: 'Timed out',
      fetchFn,
    });
    const r3 = await sendAlert({
      check: makeCheck(),
      runId: 'run-3',
      previousStatus: 'timeout',
      newStatus: 'failed',
      durationMs: 1500,
      errorMessage: 'Error',
      fetchFn,
    });

    expect(r1.sent).toBe(false);
    expect(r2.sent).toBe(false);
    expect(r3.sent).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('sends on passed -> failed and null -> timeout', async () => {
    const { fetchFn, calls } = makeMockFetch();

    const r1 = await sendAlert({
      check: makeCheck(),
      runId: 'run-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1234,
      errorMessage: 'Button not found',
      appBaseUrl: 'https://monitor.example.com',
      fetchFn,
    });
    const r2 = await sendAlert({
      check: makeCheck(),
      runId: 'run-2',
      previousStatus: null,
      newStatus: 'timeout',
      durationMs: 120000,
      errorMessage: 'Run timed out after 120000ms',
      fetchFn,
    });

    expect(r1).toEqual({ sent: true });
    expect(r2).toEqual({ sent: true });
    expect(calls).toHaveLength(2);
  });

  it('respects alertOnRecovery for failed/timeout -> passed', async () => {
    const { fetchFn, calls } = makeMockFetch();

    const skippedRecovery = await sendAlert({
      check: makeCheck({ alertOnRecovery: false }),
      runId: 'run-1',
      previousStatus: 'failed',
      newStatus: 'passed',
      durationMs: 800,
      errorMessage: null,
      fetchFn,
    });
    expect(skippedRecovery.sent).toBe(false);
    expect(calls).toHaveLength(0);

    const sentFromFailed = await sendAlert({
      check: makeCheck({ alertOnRecovery: true }),
      runId: 'run-2',
      previousStatus: 'failed',
      newStatus: 'passed',
      durationMs: 800,
      errorMessage: null,
      fetchFn,
    });
    const sentFromTimeout = await sendAlert({
      check: makeCheck({ alertOnRecovery: true }),
      runId: 'run-3',
      previousStatus: 'timeout',
      newStatus: 'passed',
      durationMs: 900,
      errorMessage: null,
      fetchFn,
    });

    expect(sentFromFailed).toEqual({ sent: true });
    expect(sentFromTimeout).toEqual({ sent: true });
    expect(calls).toHaveLength(2);
  });

  it('formats Slack webhook payload with text and blocks', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const check = makeCheck({
      alertWebhookUrl: 'https://hooks.slack.com/services/T00/B00/XXX',
    });

    const result = await sendAlert({
      check,
      runId: 'run-slack-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 2500,
      errorMessage: 'Expected 200 OK',
      appBaseUrl: 'https://monitor.example.com/',
      fetchFn,
    });

    expect(result).toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe('https://hooks.slack.com/services/T00/B00/XXX');
    expect(call.init?.method).toBe('POST');
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);

    const body = JSON.parse(String(call.init?.body)) as {
      text: string;
      blocks: Array<Record<string, unknown>>;
    };
    expect(typeof body.text).toBe('string');
    expect(body.text).toContain('Login Flow');
    expect(Array.isArray(body.blocks)).toBe(true);
    expect(body.blocks.length).toBeGreaterThan(0);
    expect(JSON.stringify(body.blocks)).toContain('https://monitor.example.com/runs/run-slack-1');
    expect(JSON.stringify(body.blocks)).toContain('Expected 200 OK');
  });

  it('formats Discord webhook payload with content and embeds for discord.com and discordapp.com', async () => {
    const { fetchFn, calls } = makeMockFetch();

    await sendAlert({
      check: makeCheck({
        alertWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      }),
      runId: 'run-disc-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 3100,
      errorMessage: 'Timeout waiting for selector',
      appBaseUrl: 'https://monitor.example.com',
      fetchFn,
    });

    await sendAlert({
      check: makeCheck({
        alertWebhookUrl: 'https://discordapp.com/api/webhooks/456/def',
        alertOnRecovery: true,
      }),
      runId: 'run-disc-2',
      previousStatus: 'failed',
      newStatus: 'passed',
      durationMs: 950,
      errorMessage: null,
      fetchFn,
    });

    expect(calls).toHaveLength(2);
    const firstBody = JSON.parse(String(calls[0].init?.body)) as {
      content: string;
      embeds: Array<Record<string, unknown>>;
    };
    expect(typeof firstBody.content).toBe('string');
    expect(firstBody.content).toContain('Login Flow');
    expect(Array.isArray(firstBody.embeds)).toBe(true);
    expect(firstBody.embeds.length).toBeGreaterThan(0);
    expect(JSON.stringify(firstBody.embeds)).toContain(
      'https://monitor.example.com/runs/run-disc-1',
    );

    const secondBody = JSON.parse(String(calls[1].init?.body)) as {
      content: string;
      embeds: Array<Record<string, unknown>>;
    };
    expect(typeof secondBody.content).toBe('string');
    expect(Array.isArray(secondBody.embeds)).toBe(true);
    expect(secondBody.embeds.length).toBeGreaterThan(0);
  });

  it('clamps Discord content to <= 2000 chars on long error messages', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const longError = 'Error: '.repeat(500);

    const result = await sendAlert({
      check: makeCheck({
        alertWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      }),
      runId: 'run-disc-long',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 4200,
      errorMessage: longError,
      fetchFn,
    });

    expect(result).toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0].init?.body)) as {
      content: string;
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    expect(body.content.length).toBeLessThanOrEqual(2000);
    const errorField = body.embeds[0].fields.find((f) => f.name === 'Error');
    expect(errorField?.value.length).toBe(1024);
  });

  it('formats generic webhook payload accurately for failed and recovered events', async () => {
    const { fetchFn, calls } = makeMockFetch();
    const check = makeCheck({
      id: 'chk-generic',
      name: 'Checkout',
      targetUrl: 'https://shop.example.com',
      alertWebhookUrl: 'https://hooks.custom.dev/notify',
      alertOnRecovery: true,
    });

    await sendAlert({
      check,
      runId: 'run-gen-1',
      previousStatus: 'passed',
      newStatus: 'timeout',
      durationMs: 120000,
      errorMessage: 'Timed out',
      appBaseUrl: 'https://monitor.example.com',
      fetchFn,
    });

    await sendAlert({
      check,
      runId: 'run-gen-2',
      previousStatus: 'timeout',
      newStatus: 'passed',
      durationMs: 850,
      errorMessage: null,
      fetchFn,
    });

    expect(calls).toHaveLength(2);

    const failBody = JSON.parse(String(calls[0].init?.body));
    expect(failBody).toEqual({
      event: 'check.failed',
      check: {
        id: 'chk-generic',
        name: 'Checkout',
        targetUrl: 'https://shop.example.com',
      },
      runId: 'run-gen-1',
      status: 'timeout',
      durationMs: 120000,
      errorMessage: 'Timed out',
      runUrl: 'https://monitor.example.com/runs/run-gen-1',
    });

    const recoverBody = JSON.parse(String(calls[1].init?.body));
    expect(recoverBody).toEqual({
      event: 'check.recovered',
      check: {
        id: 'chk-generic',
        name: 'Checkout',
        targetUrl: 'https://shop.example.com',
      },
      runId: 'run-gen-2',
      status: 'passed',
      durationMs: 850,
      errorMessage: null,
      runUrl: null,
    });
  });

  it('returns { sent: false } without throwing on rejected fetch and HTTP 500', async () => {
    const rejectingFetch = vi.fn(async () => {
      throw new Error('Network down');
    }) as unknown as typeof fetch;

    const r1 = await sendAlert({
      check: makeCheck(),
      runId: 'run-err-1',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1000,
      errorMessage: 'Boom',
      fetchFn: rejectingFetch,
    });

    expect(r1.sent).toBe(false);
    expect(r1.reason).toContain('Network down');

    const { fetchFn: serverErrorFetch } = makeMockFetch(500);
    const r2 = await sendAlert({
      check: makeCheck(),
      runId: 'run-err-2',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1000,
      errorMessage: 'Boom',
      fetchFn: serverErrorFetch,
    });

    expect(r2.sent).toBe(false);
    expect(r2.reason).toContain('500');

    const { fetchFn: unusedFetch, calls } = makeMockFetch();
    const r3 = await sendAlert({
      check: makeCheck({ alertWebhookUrl: 'not-a-valid-url' }),
      runId: 'run-err-3',
      previousStatus: 'passed',
      newStatus: 'failed',
      durationMs: 1000,
      errorMessage: 'Boom',
      fetchFn: unusedFetch,
    });

    expect(r3.sent).toBe(false);
    expect(r3.reason).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});
