import type { Check } from '../db/checks.js';
import type { RunStatus } from '../db/runs.js';

export interface SendAlertParams {
  check: Check;
  runId: string;
  previousStatus: RunStatus | null;
  newStatus: RunStatus;
  durationMs: number;
  errorMessage: string | null;
  appBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export interface SendAlertResult {
  sent: boolean;
  reason?: string;
}

type WebhookTarget = 'slack' | 'discord' | 'generic';

const FAILURE_STATUSES: ReadonlySet<RunStatus> = new Set(['failed', 'timeout']);
const WEBHOOK_TIMEOUT_MS = 10_000;

function isFailureStatus(status: RunStatus | null): boolean {
  return status !== null && FAILURE_STATUSES.has(status);
}

function buildRunUrl(appBaseUrl: string | undefined, runId: string): string | null {
  const trimmed = appBaseUrl?.trim();
  if (!trimmed) {
    return null;
  }
  return `${trimmed.replace(/\/+$/, '')}/runs/${runId}`;
}

function detectWebhookTarget(parsedUrl: URL): WebhookTarget {
  const hostname = parsedUrl.hostname.toLowerCase();
  if (hostname === 'hooks.slack.com') {
    return 'slack';
  }
  if (
    (hostname === 'discord.com' || hostname === 'discordapp.com') &&
    parsedUrl.pathname.startsWith('/api/webhooks')
  ) {
    return 'discord';
  }
  return 'generic';
}

interface AlertContext {
  check: Check;
  runId: string;
  newStatus: RunStatus;
  durationMs: number;
  errorMessage: string | null;
  runUrl: string | null;
  isRecovery: boolean;
}

function buildSummaryText(ctx: AlertContext, includeError = true): string {
  if (ctx.isRecovery) {
    return `✅ Check "${ctx.check.name}" recovered (${ctx.durationMs}ms) — ${ctx.check.targetUrl}`;
  }
  const detail = includeError && ctx.errorMessage ? `: ${ctx.errorMessage}` : '';
  return `❌ Check "${ctx.check.name}" ${ctx.newStatus} (${ctx.durationMs}ms) — ${ctx.check.targetUrl}${detail}`;
}

function buildSlackPayload(ctx: AlertContext): Record<string, unknown> {
  const text = buildSummaryText(ctx);
  const statusLabel = ctx.isRecovery ? 'Recovered (passed)' : ctx.newStatus;
  const fields: Array<{ type: 'mrkdwn'; text: string }> = [
    { type: 'mrkdwn', text: `*Status:*\n${statusLabel}` },
    { type: 'mrkdwn', text: `*Duration:*\n${ctx.durationMs}ms` },
    { type: 'mrkdwn', text: `*Target:*\n${ctx.check.targetUrl}` },
  ];

  if (ctx.runUrl) {
    fields.push({ type: 'mrkdwn', text: `*Run:*\n<${ctx.runUrl}|View run>` });
  }

  const headerText = (
    ctx.isRecovery ? `Recovered: ${ctx.check.name}` : `Check ${ctx.newStatus}: ${ctx.check.name}`
  ).slice(0, 150);

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: headerText,
      },
    },
    {
      type: 'section',
      fields,
    },
  ];

  if (ctx.errorMessage) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Error:*\n\`\`\`${ctx.errorMessage.slice(0, 2900)}\`\`\``,
      },
    });
  }

  return { text, blocks };
}

function buildDiscordPayload(ctx: AlertContext): Record<string, unknown> {
  // Discord enforces a 2,000-char limit on `content`; detailed errors live in `embed.fields`.
  const content = buildSummaryText(ctx, false).slice(0, 2000);
  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: 'Target', value: ctx.check.targetUrl.slice(0, 1024), inline: false },
    { name: 'Status', value: ctx.newStatus, inline: true },
    { name: 'Duration', value: `${ctx.durationMs}ms`, inline: true },
  ];

  if (ctx.errorMessage) {
    fields.push({
      name: 'Error',
      value: ctx.errorMessage.slice(0, 1024),
      inline: false,
    });
  }

  const embed: Record<string, unknown> = {
    title: (ctx.isRecovery
      ? `Recovered: ${ctx.check.name}`
      : `Check ${ctx.newStatus}: ${ctx.check.name}`
    ).slice(0, 256),
    color: ctx.isRecovery ? 0x22c55e : 0xef4444,
    fields,
    timestamp: new Date().toISOString(),
  };

  if (ctx.runUrl) {
    embed.url = ctx.runUrl;
  }

  return {
    content,
    embeds: [embed],
  };
}

function buildGenericPayload(ctx: AlertContext): Record<string, unknown> {
  return {
    event: ctx.isRecovery ? 'check.recovered' : 'check.failed',
    check: {
      id: ctx.check.id,
      name: ctx.check.name,
      targetUrl: ctx.check.targetUrl,
    },
    runId: ctx.runId,
    status: ctx.newStatus,
    durationMs: ctx.durationMs,
    errorMessage: ctx.errorMessage,
    runUrl: ctx.runUrl,
  };
}

function buildPayload(target: WebhookTarget, ctx: AlertContext): Record<string, unknown> {
  switch (target) {
    case 'slack':
      return buildSlackPayload(ctx);
    case 'discord':
      return buildDiscordPayload(ctx);
    case 'generic':
      return buildGenericPayload(ctx);
  }
}

/**
 * Dispatches a Slack, Discord, or generic JSON webhook notification on status transitions.
 * Never throws; returns `{ sent: false, reason }` when skipped or delivery fails.
 */
export async function sendAlert(params: SendAlertParams): Promise<SendAlertResult> {
  const { check, runId, previousStatus, newStatus, durationMs, errorMessage, appBaseUrl, fetchFn } =
    params;

  const webhookUrl = check.alertWebhookUrl?.trim();
  if (!webhookUrl) {
    return { sent: false, reason: 'no_webhook_url' };
  }

  if (newStatus === 'skipped') {
    return { sent: false, reason: 'skipped_run' };
  }

  const isFailureTransition = isFailureStatus(newStatus) && !isFailureStatus(previousStatus);
  const isRecoveryTransition = newStatus === 'passed' && isFailureStatus(previousStatus);

  if (!isFailureTransition && !isRecoveryTransition) {
    return { sent: false, reason: 'no_alertable_transition' };
  }

  if (isRecoveryTransition && !check.alertOnRecovery) {
    return { sent: false, reason: 'recovery_alerts_disabled' };
  }

  try {
    const parsedUrl = new URL(webhookUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { sent: false, reason: 'invalid_webhook_protocol' };
    }
    const target = detectWebhookTarget(parsedUrl);
    const payload = buildPayload(target, {
      check,
      runId,
      newStatus,
      durationMs,
      errorMessage,
      runUrl: buildRunUrl(appBaseUrl, runId),
      isRecovery: isRecoveryTransition,
    });

    const doFetch = fetchFn ?? fetch;
    const response = await doFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });

    if (!response.ok) {
      return { sent: false, reason: `HTTP ${response.status}` };
    }

    return { sent: true };
  } catch (error) {
    return {
      sent: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
