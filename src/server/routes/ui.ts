import { Hono } from 'hono';
import type { Check } from '../../db/checks.js';
import type { Run, RunStatus } from '../../db/runs.js';
import type { AppDeps } from '../app.js';

export const AI_OFF_BANNER =
  'AI steps are off. Add OPENROUTER_API_KEY, AI_GATEWAY_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, XAI_API_KEY, or OPENAI_COMPATIBLE_BASE_URL in Railway → Variables to write checks in plain English. Script checks still work.';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const EXAMPLE_CHECK_SCRIPT = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('Monitor login page renders', async ({ app, screen }) => {
  await app.open('/login');
  await expect(screen.getByRole('heading', 'Sign in')).toBeVisible();
});`;

const DEFAULT_SCRIPT_TEMPLATE = `import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('home page renders', async ({ app, screen }) => {
  await app.open('/');
  await expect(screen.getByRole('heading')).toBeVisible();
});`;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(date: Date | null): string {
  if (!date) return '—';
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function statusBadge(status: RunStatus | null): string {
  const label = status ?? 'never';
  return `<span class="badge badge-${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

function isImageArtifact(path: string): boolean {
  const dotIdx = path.lastIndexOf('.');
  if (dotIdx === -1) return false;
  return IMAGE_EXTENSIONS.has(path.slice(dotIdx).toLowerCase());
}

function encodeArtifactPath(artifactPath: string): string {
  return artifactPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

const BASE_STYLES = `
:root {
  color-scheme: dark;
  --bg: #0b0f17;
  --panel: #131a26;
  --panel-alt: #1a2333;
  --border: #253147;
  --text: #e6edf7;
  --muted: #8fa1bc;
  --accent: #3b82f6;
  --accent-hover: #2563eb;
  --danger: #ef4444;
  --success: #22c55e;
  --warn: #f59e0b;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}
a { color: #60a5fa; text-decoration: none; }
a:hover { text-decoration: underline; }
header {
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  padding: 14px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.brand { font-weight: 700; font-size: 1.05rem; color: var(--text); }
nav { display: flex; align-items: center; gap: 12px; }
main {
  flex: 1;
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px;
}
footer {
  border-top: 1px solid var(--border);
  background: var(--panel);
  color: var(--muted);
  font-size: 0.85rem;
  padding: 14px 24px;
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  justify-content: space-between;
}
.banner {
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(245, 158, 11, 0.45);
  color: #fde68a;
  padding: 12px 16px;
  border-radius: 8px;
  margin-bottom: 20px;
  font-size: 0.92rem;
}
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 20px;
  margin-bottom: 20px;
}
.row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
table { width: 100%; border-collapse: collapse; }
th, td {
  text-align: left;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
th { color: var(--muted); font-weight: 600; font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.04em; }
.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--panel-alt);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 7px 12px;
  font-size: 0.88rem;
  cursor: pointer;
}
.btn:hover { background: #222e42; text-decoration: none; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn-primary:hover { background: var(--accent-hover); }
.btn-danger { background: rgba(239, 68, 68, 0.15); border-color: rgba(239, 68, 68, 0.5); color: #fca5a5; }
.btn-danger:hover { background: rgba(239, 68, 68, 0.25); }
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 600;
  text-transform: uppercase;
}
.badge-passed { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.badge-failed { background: rgba(239, 68, 68, 0.16); color: #fca5a5; }
.badge-timeout { background: rgba(245, 158, 11, 0.18); color: #fcd34d; }
.badge-running { background: rgba(59, 130, 246, 0.2); color: #93c5fd; }
.badge-skipped { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
.badge-never { background: rgba(148, 163, 184, 0.14); color: var(--muted); }
label { display: block; font-size: 0.88rem; color: var(--muted); margin-bottom: 6px; }
input[type="text"], input[type="url"], input[type="password"], textarea, select {
  width: 100%;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 9px 11px;
  font-size: 0.92rem;
  font-family: inherit;
}
textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-height: 180px; }
.field { margin-bottom: 16px; }
.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
.muted { color: var(--muted); font-size: 0.88rem; }
.error-box {
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #fecaca;
  padding: 12px 14px;
  border-radius: 8px;
  white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.85rem;
}
pre {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 14px;
  overflow-x: auto;
  font-size: 0.84rem;
}
.gallery {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 14px;
}
.gallery figure {
  margin: 0;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.gallery img { width: 100%; height: auto; display: block; }
.gallery figcaption { padding: 8px 10px; font-size: 0.8rem; color: var(--muted); word-break: break-all; }
.step-row { display: flex; gap: 8px; margin-bottom: 8px; align-items: center; }
.step-row select { width: 110px; flex-shrink: 0; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.login-card { max-width: 400px; margin: 72px auto; }
`;

export function renderLoginPage(errorMessage?: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in · e2e Monitor</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <main>
    <div class="card login-card">
      <h1>Sign in</h1>
      <p class="muted">Enter the admin password to access e2e Monitor.</p>
      ${errorMessage ? `<div class="error-box" style="margin-bottom:16px">${escapeHtml(errorMessage)}</div>` : ''}
      <form method="POST" action="/login">
        <div class="field">
          <label for="password">Admin password</label>
          <input id="password" name="password" type="password" required autofocus autocomplete="current-password" />
        </div>
        <button class="btn btn-primary" type="submit" style="width:100%; justify-content:center">Sign in</button>
      </form>
    </div>
  </main>
</body>
</html>`;
}

function renderLayout(deps: AppDeps, title: string, content: string, extraHead = ''): string {
  const aiFooter = deps.config.ai
    ? `AI: ${escapeHtml(deps.config.ai.provider)} · ${escapeHtml(deps.config.ai.model)}`
    : 'AI: not configured';
  const banner =
    deps.config.ai === null
      ? `<div class="banner" role="status">${escapeHtml(AI_OFF_BANNER)}</div>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} · e2e Monitor</title>
  ${extraHead}
  <style>${BASE_STYLES}</style>
</head>
<body>
  <header>
    <a class="brand" href="/">e2e Monitor</a>
    <nav>
      <a class="btn btn-primary" href="/checks/new">New Check</a>
      <form method="POST" action="/logout" style="margin:0">
        <button class="btn" type="submit">Sign out</button>
      </form>
    </nav>
  </header>
  <main>
    ${banner}
    ${content}
  </main>
  <footer>
    <span>e2e Monitor v${escapeHtml(deps.versions.appVersion)} · e2e v${escapeHtml(deps.versions.e2eVersion)}</span>
    <span>${aiFooter}</span>
  </footer>
</body>
</html>`;
}

function renderCheckEditorForm(deps: AppDeps, check: Check | null): string {
  const aiEnabled = deps.config.ai !== null;
  const isEdit = check !== null;
  const effectiveMode: 'steps' | 'script' = check
    ? check.mode
    : aiEnabled
      ? 'steps'
      : 'script';
  const initialSteps = check?.steps ?? [{ type: 'assert' as const, text: '' }];
  const initialScript = check?.script || DEFAULT_SCRIPT_TEMPLATE;

  const stepsJsonSafe = JSON.stringify(initialSteps).replace(/</g, '\\u003c');

  return `
    <div id="form-error" class="error-box" style="display:none; margin-bottom:16px"></div>
    <form id="check-form" class="card">
      <div class="grid-2">
        <div class="field">
          <label for="name">Name</label>
          <input id="name" name="name" type="text" required value="${escapeHtml(check?.name ?? '')}" placeholder="Checkout flow" />
        </div>
        <div class="field">
          <label for="targetUrl">Target URL</label>
          <input id="targetUrl" name="targetUrl" type="url" required value="${escapeHtml(check?.targetUrl ?? '')}" placeholder="https://example.com" />
        </div>
      </div>

      <div class="grid-2">
        <div class="field">
          <label for="cron">Cron schedule</label>
          <input id="cron" name="cron" type="text" required value="${escapeHtml(check?.cron ?? '*/5 * * * *')}" placeholder="*/5 * * * *" />
          <div class="muted" style="margin-top:4px">Standard 5-field cron (e.g. <code>*/5 * * * *</code>)</div>
        </div>
        <div class="field">
          <label for="alertWebhookUrl">Alert Webhook URL (optional)</label>
          <input id="alertWebhookUrl" name="alertWebhookUrl" type="url" value="${escapeHtml(check?.alertWebhookUrl ?? '')}" placeholder="https://hooks.slack.com/services/..." />
        </div>
      </div>

      <div class="field" style="display:flex; gap:20px; flex-wrap:wrap">
        <label style="display:inline-flex; align-items:center; gap:8px; color:var(--text); margin:0">
          <input id="enabled" name="enabled" type="checkbox" ${check ? (check.enabled ? 'checked' : '') : 'checked'} />
          Enabled
        </label>
        <label style="display:inline-flex; align-items:center; gap:8px; color:var(--text); margin:0">
          <input id="alertOnRecovery" name="alertOnRecovery" type="checkbox" ${check ? (check.alertOnRecovery ? 'checked' : '') : 'checked'} />
          Alert on recovery
        </label>
      </div>

      <div class="field">
        <label>Mode</label>
        <div style="display:flex; gap:16px; align-items:center; flex-wrap:wrap">
          <label style="display:inline-flex; align-items:center; gap:6px; color:var(--text); margin:0">
            <input type="radio" name="mode" value="steps" ${effectiveMode === 'steps' ? 'checked' : ''} ${!aiEnabled ? 'disabled' : ''} />
            Steps (AI natural language)${!aiEnabled ? ' — requires API key' : ''}
          </label>
          <label style="display:inline-flex; align-items:center; gap:6px; color:var(--text); margin:0">
            <input type="radio" name="mode" value="script" ${effectiveMode === 'script' ? 'checked' : ''} />
            Script (TypeScript)
          </label>
        </div>
      </div>

      <div id="steps-section" class="field" style="display:${effectiveMode === 'steps' ? 'block' : 'none'}">
        <label>Steps</label>
        <div id="steps-list"></div>
        <button type="button" class="btn" id="add-step-btn">+ Add step</button>
      </div>

      <div id="script-section" class="field" style="display:${effectiveMode === 'script' ? 'block' : 'none'}">
        <label for="script">Playwright / e2e Test Script</label>
        <textarea id="script" name="script">${escapeHtml(initialScript)}</textarea>
      </div>

      <div class="actions">
        <button class="btn btn-primary" type="submit">${isEdit ? 'Save changes' : 'Create check'}</button>
        <a class="btn" href="/">Cancel</a>
        ${isEdit ? `<button class="btn btn-danger" type="button" id="delete-check-btn" style="margin-left:auto">Delete check</button>` : ''}
      </div>
    </form>

    <script>
      (function () {
        const isEdit = ${isEdit ? 'true' : 'false'};
        const checkId = ${isEdit ? JSON.stringify(check.id) : 'null'};
        let steps = ${stepsJsonSafe};
        const stepsList = document.getElementById('steps-list');
        const stepsSection = document.getElementById('steps-section');
        const scriptSection = document.getElementById('script-section');
        const errorBox = document.getElementById('form-error');

        function renderSteps() {
          stepsList.innerHTML = '';
          steps.forEach((step, idx) => {
            const row = document.createElement('div');
            row.className = 'step-row';

            const sel = document.createElement('select');
            ['act', 'assert'].forEach((t) => {
              const opt = document.createElement('option');
              opt.value = t;
              opt.textContent = t;
              if (step.type === t) opt.selected = true;
              sel.appendChild(opt);
            });
            sel.onchange = () => { steps[idx].type = sel.value; };

            const inp = document.createElement('input');
            inp.type = 'text';
            inp.value = step.text || '';
            inp.placeholder = step.type === 'act' ? 'Click Sign in' : 'Dashboard is visible';
            inp.oninput = () => { steps[idx].text = inp.value; };

            const rmBtn = document.createElement('button');
            rmBtn.type = 'button';
            rmBtn.className = 'btn btn-danger';
            rmBtn.textContent = 'Remove';
            rmBtn.onclick = () => { steps.splice(idx, 1); renderSteps(); };

            row.appendChild(sel);
            row.appendChild(inp);
            row.appendChild(rmBtn);
            stepsList.appendChild(row);
          });
        }

        document.getElementById('add-step-btn').addEventListener('click', () => {
          steps.push({ type: 'act', text: '' });
          renderSteps();
        });

        document.querySelectorAll('input[name="mode"]').forEach((radio) => {
          radio.addEventListener('change', () => {
            const mode = document.querySelector('input[name="mode"]:checked')?.value || 'script';
            stepsSection.style.display = mode === 'steps' ? 'block' : 'none';
            scriptSection.style.display = mode === 'script' ? 'block' : 'none';
          });
        });

        renderSteps();

        document.getElementById('check-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          errorBox.style.display = 'none';
          const mode = document.querySelector('input[name="mode"]:checked')?.value || 'script';
          const payload = {
            name: document.getElementById('name').value,
            targetUrl: document.getElementById('targetUrl').value,
            cron: document.getElementById('cron').value,
            alertWebhookUrl: document.getElementById('alertWebhookUrl').value || null,
            enabled: document.getElementById('enabled').checked,
            alertOnRecovery: document.getElementById('alertOnRecovery').checked,
            mode,
            steps: steps.filter((s) => s.text && s.text.trim().length > 0),
            script: document.getElementById('script').value,
          };

          const url = isEdit ? '/api/checks/' + encodeURIComponent(checkId) : '/api/checks';
          const method = isEdit ? 'PATCH' : 'POST';
          const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            errorBox.textContent = data.error || 'Request failed (' + res.status + ')';
            errorBox.style.display = 'block';
            return;
          }
          window.location.href = '/checks/' + encodeURIComponent(data.id || checkId);
        });

        const deleteBtn = document.getElementById('delete-check-btn');
        if (deleteBtn) {
          deleteBtn.addEventListener('click', async () => {
            if (!confirm('Delete this check and all its run history?')) return;
            const res = await fetch('/api/checks/' + encodeURIComponent(checkId), { method: 'DELETE' });
            if (res.ok) window.location.href = '/';
          });
        }
      })();
    </script>
  `;
}

function renderRunScript(port: number): string {
  const exampleScriptJson = JSON.stringify(EXAMPLE_CHECK_SCRIPT).replace(/</g, '\\u003c');
  const exampleTargetUrl = JSON.stringify(`http://127.0.0.1:${port}`);
  return `<script>
    async function triggerCheckRun(checkId, noCache) {
      const res = await fetch('/api/checks/' + encodeURIComponent(checkId) + '/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noCache: Boolean(noCache) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 202 && data.runId) {
        window.location.href = '/runs/' + encodeURIComponent(data.runId);
        return;
      }
      alert(data.error || 'Could not start run (' + res.status + ')');
    }

    async function createExampleCheck() {
      const res = await fetch('/api/checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Self-check: Login page (sample)',
          targetUrl: ${exampleTargetUrl},
          mode: 'script',
          steps: [],
          script: ${exampleScriptJson},
          cron: '0 * * * *',
          enabled: false,
          alertOnRecovery: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 201 && data.id) {
        window.location.href = '/checks/' + encodeURIComponent(data.id);
        return;
      }
      alert(data.error || 'Could not create example check (' + res.status + ')');
    }
  </script>`;
}

/**
 * Creates the authenticated HTML dashboard routes.
 */
export function createUiRoutes(deps: AppDeps): Hono {
  const ui = new Hono();

  ui.get('/', async (c) => {
    const allChecks = await deps.checks.listChecks();

    const rows = allChecks
      .map((check) => {
        const nextRun = deps.scheduler.getNextRun(check.id);
        return `<tr>
          <td>
            <a href="/checks/${encodeURIComponent(check.id)}"><strong>${escapeHtml(check.name)}</strong></a>
            ${check.enabled ? '' : ' <span class="muted">(paused)</span>'}
          </td>
          <td>${statusBadge(check.lastStatus)}</td>
          <td class="muted">${escapeHtml(check.targetUrl)}</td>
          <td><code>${escapeHtml(check.cron)}</code></td>
          <td class="muted">${escapeHtml(formatDate(nextRun))}</td>
          <td>
            <div class="actions">
              <button class="btn" type="button" onclick="triggerCheckRun(${escapeHtml(JSON.stringify(check.id))}, false)">Run Now</button>
              <button class="btn" type="button" onclick="triggerCheckRun(${escapeHtml(JSON.stringify(check.id))}, true)">Run Without Cache</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');

    const content = `
      <div class="row-between" style="margin-bottom:16px">
        <h1 style="margin:0">Checks</h1>
        <a class="btn btn-primary" href="/checks/new">New Check</a>
      </div>
      <div class="card" style="padding:0; overflow-x:auto">
        ${
          allChecks.length === 0
            ? `<div style="padding:32px; text-align:center" class="muted">
                <p style="margin-top:0">No checks yet. <a href="/checks/new">Create your first check</a> or try a sample check right away.</p>
                <button class="btn btn-primary" type="button" onclick="createExampleCheck()">Create Example Check</button>
              </div>`
            : `<table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Status</th>
                    <th>Target URL</th>
                    <th>Cron</th>
                    <th>Next Run</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>`
        }
      </div>
      ${renderRunScript(deps.config.port)}
    `;

    return c.html(renderLayout(deps, 'Dashboard', content));
  });

  ui.get('/checks/new', (c) => {
    const content = `
      <div class="row-between" style="margin-bottom:16px">
        <h1 style="margin:0">New Check</h1>
        <a class="btn" href="/">← Back to Checks</a>
      </div>
      ${renderCheckEditorForm(deps, null)}
    `;
    return c.html(renderLayout(deps, 'New Check', content));
  });

  ui.get('/checks/:id', async (c) => {
    const id = c.req.param('id');
    const check = await deps.checks.getCheck(id);
    if (!check) {
      return c.html(renderLayout(deps, 'Not Found', '<h1>Check not found</h1><a href="/">← Back</a>'), 404);
    }

    const recentRuns = await deps.runs.listRunsForCheck(check.id, 50);
    const origin = (deps.config.appBaseUrl?.trim() || new URL(c.req.url).origin).replace(/\/+$/, '');
    const webhookUrl = `${origin}/api/trigger/${check.webhookToken}`;

    const runRows = recentRuns
      .map(
        (run: Run) => `<tr>
          <td><a href="/runs/${encodeURIComponent(run.id)}"><code>${escapeHtml(run.id.slice(0, 8))}</code></a></td>
          <td>${statusBadge(run.status)}</td>
          <td>${escapeHtml(run.trigger)}${run.noCache ? ' (no-cache)' : ''}</td>
          <td>${escapeHtml(formatDuration(run.durationMs))}</td>
          <td class="muted">${escapeHtml(formatDate(run.startedAt))}</td>
          <td class="muted">${escapeHtml((run.errorMessage ?? '').slice(0, 100))}</td>
        </tr>`,
      )
      .join('');

    const content = `
      <div class="row-between" style="margin-bottom:16px">
        <div>
          <h1 style="margin:0">${escapeHtml(check.name)}</h1>
          <div class="muted" style="margin-top:4px">${statusBadge(check.lastStatus)} · ${escapeHtml(check.targetUrl)}</div>
        </div>
        <div class="actions">
          <button class="btn btn-primary" type="button" onclick="triggerCheckRun(${escapeHtml(JSON.stringify(check.id))}, false)">Run Now</button>
          <button class="btn" type="button" onclick="triggerCheckRun(${escapeHtml(JSON.stringify(check.id))}, true)">Run Without Cache</button>
          <a class="btn" href="/">← Back</a>
        </div>
      </div>

      <div class="card">
        <label for="webhook-url">Webhook trigger URL (POST)</label>
        <div style="display:flex; gap:8px">
          <input id="webhook-url" type="text" readonly value="${escapeHtml(webhookUrl)}" />
          <button class="btn" type="button" onclick="navigator.clipboard?.writeText(document.getElementById('webhook-url').value)">Copy</button>
        </div>
      </div>

      ${renderCheckEditorForm(deps, check)}

      <div class="card" style="padding:0; overflow-x:auto">
        <div style="padding:16px 20px; border-bottom:1px solid var(--border)">
          <h2 style="margin:0; font-size:1.05rem">Recent Runs</h2>
        </div>
        ${
          recentRuns.length === 0
            ? `<div style="padding:24px" class="muted">No runs recorded yet.</div>`
            : `<table>
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Status</th>
                    <th>Trigger</th>
                    <th>Duration</th>
                    <th>Started</th>
                    <th>Error</th>
                  </tr>
                </thead>
                <tbody>${runRows}</tbody>
              </table>`
        }
      </div>
      ${renderRunScript(deps.config.port)}
    `;

    return c.html(renderLayout(deps, check.name, content));
  });

  ui.get('/runs/:runId', async (c) => {
    const run = await deps.runs.getRun(c.req.param('runId'));
    if (!run) {
      return c.html(renderLayout(deps, 'Not Found', '<h1>Run not found</h1><a href="/">← Back</a>'), 404);
    }

    const check = await deps.checks.getCheck(run.checkId);
    const images = run.artifacts.filter(isImageArtifact);
    const otherArtifacts = run.artifacts.filter((a) => !isImageArtifact(a));

    const galleryHtml =
      images.length > 0
        ? `<div class="card">
            <h2 style="margin-top:0; font-size:1.05rem">Screenshots</h2>
            <div class="gallery">
              ${images
                .map((img) => {
                  const href = `/api/runs/${encodeURIComponent(run.id)}/artifacts/${encodeArtifactPath(img)}`;
                  return `<figure>
                    <a href="${escapeHtml(href)}" target="_blank" rel="noopener">
                      <img src="${escapeHtml(href)}" alt="${escapeHtml(img)}" loading="lazy" />
                    </a>
                    <figcaption>${escapeHtml(img)}</figcaption>
                  </figure>`;
                })
                .join('')}
            </div>
          </div>`
        : '';

    const otherArtifactsHtml =
      otherArtifacts.length > 0
        ? `<div class="card">
            <h2 style="margin-top:0; font-size:1.05rem">Artifacts</h2>
            <ul>
              ${otherArtifacts
                .map((art) => {
                  const href = `/api/runs/${encodeURIComponent(run.id)}/artifacts/${encodeArtifactPath(art)}`;
                  return `<li><a href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(art)}</a></li>`;
                })
                .join('')}
            </ul>
          </div>`
        : '';

    const reportHtml =
      run.reportJson !== null
        ? `<div class="card">
            <h2 style="margin-top:0; font-size:1.05rem">report.json</h2>
            <pre><code>${escapeHtml(JSON.stringify(run.reportJson, null, 2))}</code></pre>
          </div>`
        : '';

    const isRunning = run.status === 'running';
    const extraHead = isRunning ? '<meta http-equiv="refresh" content="3" />' : '';
    const content = `
      <div class="row-between" style="margin-bottom:16px">
        <div>
          <h1 style="margin:0">Run ${escapeHtml(run.id.slice(0, 8))}</h1>
          <div class="muted" style="margin-top:4px">
            ${statusBadge(run.status)}
            ${check ? ` · <a href="/checks/${encodeURIComponent(check.id)}">${escapeHtml(check.name)}</a>` : ''}${isRunning ? ' · Auto-refreshing every 3s…' : ''}
          </div>
        </div>
        <a class="btn" href="${check ? `/checks/${encodeURIComponent(check.id)}` : '/'}">← Back</a>
      </div>

      <div class="card grid-2">
        <div><span class="muted">Trigger</span><div>${escapeHtml(run.trigger)}${run.noCache ? ' (no-cache)' : ''}</div></div>
        <div><span class="muted">Duration</span><div>${escapeHtml(formatDuration(run.durationMs))}</div></div>
        <div><span class="muted">Started</span><div>${escapeHtml(formatDate(run.startedAt))}</div></div>
        <div><span class="muted">Finished</span><div>${escapeHtml(formatDate(run.finishedAt))}</div></div>
      </div>

      ${
        run.errorMessage
          ? `<div class="card">
              <h2 style="margin-top:0; font-size:1.05rem">Error</h2>
              <div class="error-box">${escapeHtml(run.errorMessage)}</div>
            </div>`
          : ''
      }

      ${galleryHtml}
      ${otherArtifactsHtml}
      ${reportHtml}
    `;

    return c.html(renderLayout(deps, `Run ${run.id.slice(0, 8)}`, content, extraHead));
  });

  return ui;
}
