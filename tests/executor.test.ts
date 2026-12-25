import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Check } from '../src/db/checks.js';
import { createExecutor } from '../src/runner/executor.js';

type SpawnOptions = { cwd: string; env: NodeJS.ProcessEnv; detached?: boolean };

class FakeChild extends EventEmitter {
  pid: number;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.killed = true;
    this.finish(null, typeof signal === 'string' ? signal : 'SIGKILL');
    return true;
  });
  private done = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.done) return;
    this.done = true;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
  child: FakeChild;
}

function makeSpawn(onSpawn: (call: SpawnCall) => void | Promise<void>) {
  const calls: SpawnCall[] = [];
  let nextPid = 1000;
  const fn = vi.fn((command: string, args: string[], options: SpawnOptions) => {
    const child = new FakeChild(nextPid++);
    const call = { command, args, options, child };
    calls.push(call);
    // Let the executor attach its listeners before the fake child acts.
    setImmediate(() => {
      void onSpawn(call);
    });
    return child;
  });
  return { spawnFn: fn as unknown as typeof spawn, calls };
}

function makeCheck(overrides: Partial<Check> = {}): Check {
  return {
    id: 'check-1',
    name: 'Homepage works',
    targetUrl: 'https://example.com',
    mode: 'script',
    steps: [],
    script: "import { test } from '@e2e-dev/web';\ntest('x', async () => {});\n",
    cron: '*/5 * * * *',
    enabled: true,
    webhookToken: 'token',
    alertWebhookUrl: null,
    alertOnRecovery: true,
    lastStatus: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

async function writeReport(cwd: string, report: Record<string, unknown> = { schemaVersion: 'report-1' }) {
  await mkdir(join(cwd, '.e2e'), { recursive: true });
  await writeFile(join(cwd, '.e2e', 'report.json'), JSON.stringify(report));
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'e2e-monitor-exec-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('createExecutor', () => {
  it('passes on exit 0 with a report, writing files and copying artifacts', async () => {
    const { spawnFn, calls } = makeSpawn(async ({ options, child }) => {
      await writeReport(options.cwd, { schemaVersion: 'report-1', run: { status: 'passed' } });
      const resultDir = join(options.cwd, '.e2e', 'results', 'homepage-works-abc');
      await mkdir(resultDir, { recursive: true });
      await writeFile(join(resultDir, 'trace.md'), '# trace');
      await mkdir(join(options.cwd, '.e2e', 'cache'), { recursive: true });
      await writeFile(join(options.cwd, '.e2e', 'cache', 'replay.json'), '{}');
      child.stdout.write('all good\n');
      child.finish(0);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });
    const check = makeCheck();

    const result = await executor.executeCheck(check, 'run-1');

    expect(result.status).toBe('passed');
    expect(result.errorMessage).toBeNull();
    expect(result.reportJson).toEqual({ schemaVersion: 'report-1', run: { status: 'passed' } });
    expect(result.stdout).toContain('all good');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.artifacts).toEqual(['homepage-works-abc/trace.md']);

    const checkDir = join(dataDir, 'checks', check.id);
    expect(await readFile(join(checkDir, 'check.e2e.ts'), 'utf8')).toBe(check.script);
    expect(await readFile(join(checkDir, 'e2e.config.ts'), 'utf8')).toContain('https://example.com');
    expect(await readFile(join(dataDir, 'runs', 'run-1', 'homepage-works-abc', 'trace.md'), 'utf8')).toBe('# trace');
    expect(existsSync(join(dataDir, 'runs', 'run-1', 'cache'))).toBe(false);
    // Replay cache survives the run.
    expect(existsSync(join(checkDir, '.e2e', 'cache', 'replay.json'))).toBe(true);

    // node_modules symlink points at the app's own node_modules.
    const link = await readlink(join(checkDir, 'node_modules'));
    expect(existsSync(join(link, 'e2e'))).toBe(true);
    expect(existsSync(join(link, '@e2e-dev', 'web'))).toBe(true);

    const call = calls[0]!;
    expect(call.command).toBe(process.execPath);
    expect(call.args.slice(-2)).toEqual(['run', 'check.e2e.ts']);
    expect(call.args[0]).toMatch(/[/\\]e2e[/\\].*bin\.js$/);
    expect(call.options.cwd).toBe(checkDir);
    expect(call.options.env.CI).toBe('1');
    expect(call.options.detached).toBe(true);
  });

  it('adds --no-cache when requested', async () => {
    const { spawnFn, calls } = makeSpawn(async ({ options, child }) => {
      await writeReport(options.cwd);
      child.finish(0);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-1', { noCache: true });

    expect(result.status).toBe('passed');
    expect(calls[0]!.args.slice(-3)).toEqual(['run', 'check.e2e.ts', '--no-cache']);
  });

  it('strips ADMIN_PASSWORD and DATABASE_URL from the subprocess environment', async () => {
    const prevAdmin = process.env.ADMIN_PASSWORD;
    const prevDb = process.env.DATABASE_URL;
    process.env.ADMIN_PASSWORD = 'top-secret-admin-pw';
    process.env.DATABASE_URL = 'postgres://user:pass@host:5432/db';
    try {
      const { spawnFn, calls } = makeSpawn(async ({ options, child }) => {
        await writeReport(options.cwd);
        child.finish(0);
      });
      const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

      const result = await executor.executeCheck(makeCheck(), 'run-1');

      expect(result.status).toBe('passed');
      expect(calls[0]!.options.env.ADMIN_PASSWORD).toBeUndefined();
      expect(calls[0]!.options.env.DATABASE_URL).toBeUndefined();
      expect(calls[0]!.options.env.CI).toBe('1');
      expect(calls[0]!.options.env.NO_COLOR).toBe('1');
    } finally {
      if (prevAdmin === undefined) delete process.env.ADMIN_PASSWORD;
      else process.env.ADMIN_PASSWORD = prevAdmin;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });

  it('strips ANSI escape codes from errorMessage on failure', async () => {
    const { spawnFn } = makeSpawn(async ({ options, child }) => {
      await writeReport(options.cwd);
      child.stderr.write('\u001b[31mFAIL\u001b[39m assertion failed\n');
      child.finish(1);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-ansi');

    expect(result.status).toBe('failed');
    expect(result.errorMessage).toBe('FAIL assertion failed');
  });

  it('repairs a node_modules symlink that points elsewhere', async () => {
    const checkDir = join(dataDir, 'checks', 'check-1');
    await mkdir(checkDir, { recursive: true });
    const { symlink } = await import('node:fs/promises');
    await symlink(dataDir, join(checkDir, 'node_modules'), 'dir');
    const { spawnFn } = makeSpawn(async ({ options, child }) => {
      await writeReport(options.cwd);
      child.finish(0);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    await executor.executeCheck(makeCheck(), 'run-1');

    const link = await readlink(join(checkDir, 'node_modules'));
    expect(link).not.toBe(dataDir);
    expect(existsSync(join(link, 'e2e'))).toBe(true);
  });

  it('fails on non-zero exit with the stderr tail as errorMessage', async () => {
    const { spawnFn } = makeSpawn(async ({ options, child }) => {
      await writeReport(options.cwd, { schemaVersion: 'report-1', run: { status: 'failed' } });
      child.stderr.write('noise\n'.repeat(10));
      child.stderr.write('Expected heading "Welcome" to be visible\n');
      child.finish(1);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(result.status).toBe('failed');
    expect(result.errorMessage).toContain('Expected heading "Welcome" to be visible');
    expect(result.reportJson).toEqual({ schemaVersion: 'report-1', run: { status: 'failed' } });
  });

  it('fails when report.json is missing, ignoring a stale report from a previous run', async () => {
    const checkDir = join(dataDir, 'checks', 'check-1');
    await writeReport(checkDir, { stale: true });
    await mkdir(join(checkDir, '.e2e', 'results', 'old'), { recursive: true });
    await writeFile(join(checkDir, '.e2e', 'results', 'old', 'trace.md'), 'old');
    await mkdir(join(checkDir, '.e2e', 'cache'), { recursive: true });
    await writeFile(join(checkDir, '.e2e', 'cache', 'keep.json'), '{}');
    const { spawnFn } = makeSpawn(({ child }) => child.finish(0));
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(result.status).toBe('failed');
    expect(result.errorMessage).toContain('report.json');
    expect(result.reportJson).toBeNull();
    expect(result.artifacts).toEqual([]);
    expect(existsSync(join(checkDir, '.e2e', 'cache', 'keep.json'))).toBe(true);
  });

  it('caps stdout and stderr at 64 KB each', async () => {
    const { spawnFn } = makeSpawn(async ({ options, child }) => {
      await writeReport(options.cwd);
      child.stdout.write('a'.repeat(100 * 1024));
      child.stderr.write('b'.repeat(100 * 1024) + 'END');
      child.finish(0);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64 * 1024);
    expect(result.stderr.endsWith('END')).toBe(true);
  });

  it('returns skipped for the same check while it is running', async () => {
    let first: SpawnCall | undefined;
    const { spawnFn, calls } = makeSpawn((call) => {
      first = call;
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });
    const check = makeCheck();

    const running = executor.executeCheck(check, 'run-1');
    expect(executor.isCheckRunning(check.id)).toBe(true);

    const skipped = await executor.executeCheck(check, 'run-2');
    expect(skipped.status).toBe('skipped');
    expect(skipped.errorMessage).toMatch(/already running/i);

    await vi.waitFor(() => expect(first).toBeDefined());
    await writeReport(first!.options.cwd);
    first!.child.finish(0);
    expect((await running).status).toBe('passed');
    expect(calls).toHaveLength(1);
    expect(executor.isCheckRunning(check.id)).toBe(false);
  });

  it('never runs more than maxConcurrentRuns spawns at once', async () => {
    let live = 0;
    let maxLive = 0;
    const pending: SpawnCall[] = [];
    const { spawnFn, calls } = makeSpawn((call) => {
      live++;
      maxLive = Math.max(maxLive, live);
      call.child.on('exit', () => live--);
      pending.push(call);
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 2, spawnFn });

    const runs = ['a', 'b', 'c'].map((id) => executor.executeCheck(makeCheck({ id }), `run-${id}`));

    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(2);

    const finishNext = async () => {
      const call = pending.shift()!;
      await writeReport(call.options.cwd);
      call.child.finish(0);
    };
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await finishNext();
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await finishNext();
    await finishNext();

    const results = await Promise.all(runs);
    expect(results.map((r) => r.status)).toEqual(['passed', 'passed', 'passed']);
    expect(maxLive).toBe(2);
  });

  it('kills the process group with SIGKILL and returns timeout when the run hangs', async () => {
    const { spawnFn, calls } = makeSpawn(() => {
      // never exits on its own
    });
    const killProcessGroup = vi.fn((pid: number, signal: NodeJS.Signals) => {
      const call = calls.find((c) => c.child.pid === pid)!;
      call.child.finish(null, signal);
    });
    const executor = createExecutor({
      dataDir,
      ai: null,
      runTimeoutMs: 50,
      maxConcurrentRuns: 2,
      spawnFn,
      killProcessGroup,
    });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(result.status).toBe('timeout');
    expect(result.errorMessage).toMatch(/timed out|exceeded/i);
    expect(killProcessGroup).toHaveBeenCalledWith(calls[0]!.child.pid, 'SIGKILL');
    expect(executor.isCheckRunning('check-1')).toBe(false);
  });

  it('falls back to child.kill(SIGKILL) when the group kill throws', async () => {
    const { spawnFn, calls } = makeSpawn(() => {});
    const killProcessGroup = vi.fn(() => {
      throw new Error('ESRCH');
    });
    const executor = createExecutor({
      dataDir,
      ai: null,
      runTimeoutMs: 50,
      maxConcurrentRuns: 2,
      spawnFn,
      killProcessGroup,
    });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(result.status).toBe('timeout');
    expect(calls[0]!.child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('uses process.kill on the negative pid by default', async () => {
    const { spawnFn, calls } = makeSpawn(() => {});
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
      const call = calls.find((c) => c.child.pid === -pid);
      call?.child.finish(null, 'SIGKILL');
      return true;
    });
    try {
      const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 50, maxConcurrentRuns: 2, spawnFn });
      const result = await executor.executeCheck(makeCheck(), 'run-1');
      expect(result.status).toBe('timeout');
      expect(killSpy).toHaveBeenCalledWith(-calls[0]!.child.pid, 'SIGKILL');
    } finally {
      killSpy.mockRestore();
    }
  });

  it('really kills the whole process group (grandchildren included) on timeout', async () => {
    const { spawn: realSpawn } = await import('node:child_process');
    const grandchild = "setInterval(() => {}, 1000)";
    const parent = [
      "const { spawn } = require('node:child_process');",
      `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });`,
      "console.log('GRANDCHILD=' + g.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const spawnFn = ((_cmd: string, _args: string[], options: Parameters<typeof spawn>[2]) =>
      realSpawn(process.execPath, ['-e', parent], options)) as unknown as typeof spawn;
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 500, maxConcurrentRuns: 1, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(result.status).toBe('timeout');
    const pid = Number(/GRANDCHILD=(\d+)/.exec(result.stdout)?.[1]);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => {
      expect(() => process.kill(pid, 0)).toThrow();
    });
  });

  it('fails (and releases the slot) when spawn emits an error', async () => {
    const { spawnFn } = makeSpawn(({ child }) => {
      child.emit('error', new Error('spawn ENOENT'));
    });
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 5000, maxConcurrentRuns: 1, spawnFn });

    const result = await executor.executeCheck(makeCheck(), 'run-1');

    expect(result.status).toBe('failed');
    expect(result.errorMessage).toContain('ENOENT');
    expect(executor.isCheckRunning('check-1')).toBe(false);
  });
});

function chromiumInstalled(): boolean {
  try {
    const require = createRequire(import.meta.url);
    const pw = require('playwright-core') as { chromium: { executablePath(): string } };
    return existsSync(pw.chromium.executablePath());
  } catch {
    return false;
  }
}

// Set SKIP_CHROMIUM_TESTS=1 where Chromium is installed but cannot launch (e.g. a restrictive sandbox).
describe.skipIf(!chromiumInstalled() || process.env.SKIP_CHROMIUM_TESTS === '1')('createExecutor (real e2e CLI + Chromium)', () => {
  let server: Server;
  let url: string;

  beforeEach(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><title>Hello</title></head><body><h1>Hello</h1></body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs a script-mode check against a local server and passes', async () => {
    const executor = createExecutor({ dataDir, ai: null, runTimeoutMs: 90_000, maxConcurrentRuns: 1 });
    const script = [
      "import { test } from '@e2e-dev/web';",
      "import { expect } from 'e2e';",
      '',
      "test('hello heading', async ({ app, screen }) => {",
      "  await app.open('/');",
      "  await expect(screen.getByRole('heading', 'Hello')).toBeVisible();",
      '});',
      '',
    ].join('\n');

    const result = await executor.executeCheck(makeCheck({ id: 'real-1', targetUrl: url, script }), 'real-run-1');

    if (result.status !== 'passed') {
      console.error(result.stdout, result.stderr, result.errorMessage);
    }
    expect(result.status).toBe('passed');
    expect(result.reportJson).not.toBeNull();
    expect(existsSync(join(dataDir, 'runs', 'real-run-1'))).toBe(true);
    expect(existsSync(join(dataDir, 'checks', 'real-1', '.e2e', 'report.json'))).toBe(true);
  }, 120_000);
});
