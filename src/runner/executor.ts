import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ResolvedAi } from '../config.js';
import type { Check } from '../db/checks.js';
import { generateE2EConfig, generateE2ETest } from './generator.js';

export type ExecutionStatus = 'passed' | 'failed' | 'timeout' | 'skipped';

export interface ExecutionResult {
  status: ExecutionStatus;
  durationMs: number;
  errorMessage: string | null;
  reportJson: Record<string, unknown> | null;
  artifacts: string[];
  stdout: string;
  stderr: string;
}

export interface ExecutorOptions {
  dataDir: string;
  ai: ResolvedAi | null;
  runTimeoutMs: number;
  maxConcurrentRuns: number;
  spawnFn?: typeof spawn;
  /** Kills a whole process group. Injectable for tests; defaults to `process.kill(-pid, signal)`. */
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

export interface Executor {
  executeCheck(check: Check, runId: string, opts?: { noCache?: boolean }): Promise<ExecutionResult>;
  isCheckRunning(checkId: string): boolean;
}

/** Max bytes of stdout/stderr kept per run (the tail is kept). */
export const OUTPUT_CAP_BYTES = 64 * 1024;
/** Max characters of output used as a failure's `errorMessage`. */
const ERROR_TAIL_CHARS = 2000;
/** How long to wait for stdio to close after the process exited before giving up on it. */
const CLOSE_GRACE_MS = 2000;

const OUTPUT_DIR = '.e2e';
const REPORT_FILE = 'report.json';
/** `e2e` writes per-test artifacts under `<output>/results` (FinishedRun.artifactsRoot). */
const RESULTS_DIR = 'results';
const CONFIG_FILE = 'e2e.config.ts';
const TEST_FILE = 'check.e2e.ts';

const require = createRequire(import.meta.url);

interface E2EInstall {
  /** The app's own node_modules directory (where `e2e` is installed). */
  nodeModules: string;
  /** Absolute path to the `e2e` CLI entry (package.json `bin.e2e`). */
  cliPath: string;
}

let cachedInstall: E2EInstall | undefined;

/**
 * Locates the installed `e2e` package. Its `exports` omit `./package.json`,
 * so resolve the main entry and walk up to the package root.
 */
function locateE2E(): E2EInstall {
  if (cachedInstall) return cachedInstall;
  let dir = dirname(require.resolve('e2e'));
  while (true) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        bin?: string | Record<string, string>;
      };
      if (pkg.name === 'e2e') {
        const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.e2e;
        if (!bin) throw new Error('The installed "e2e" package declares no "e2e" bin');
        cachedInstall = { nodeModules: dirname(dir), cliPath: resolve(dir, bin) };
        return cachedInstall;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('declares no')) throw error;
      // No/unreadable package.json here; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('Could not locate the installed "e2e" package');
    dir = parent;
  }
}

/** Ensures `${checkDir}/node_modules` is a symlink to the app's node_modules. */
async function ensureNodeModulesLink(checkDir: string, target: string): Promise<void> {
  const linkPath = join(checkDir, 'node_modules');
  try {
    const stat = await lstat(linkPath);
    if (stat.isSymbolicLink() && resolve(checkDir, await readlink(linkPath)) === target) return;
    await rm(linkPath, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await symlink(target, linkPath, 'dir');
}

/** Keeps only the last `cap` bytes of a stream. */
class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly cap: number) {}

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    this.chunks.push(buf);
    this.size += buf.length;
    if (this.size > this.cap * 2) this.compact();
  }

  private compact(): void {
    let all = Buffer.concat(this.chunks);
    if (all.length > this.cap) all = all.subarray(all.length - this.cap);
    this.chunks = [all];
    this.size = all.length;
  }

  toString(): string {
    this.compact();
    // Drop a partial UTF-8 sequence at the cut, if any.
    return this.chunks[0]?.toString('utf8').replace(/^\uFFFD+/, '') ?? '';
  }
}

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort();
}

async function readReport(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const ANSI_PATTERN = /[\u001b\u009b]\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

function tail(text: string): string {
  const trimmed = stripAnsi(text).trim();
  return trimmed.length > ERROR_TAIL_CHARS ? trimmed.slice(-ERROR_TAIL_CHARS) : trimmed;
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
  process.kill(-pid, signal);
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError: Error | null;
  stdout: string;
  stderr: string;
}

/**
 * Creates an executor that runs `e2e run` subprocesses with a global
 * concurrency limit, per-check overlap protection and a hard timeout.
 */
export function createExecutor(opts: ExecutorOptions): Executor {
  const spawnFn = opts.spawnFn ?? spawn;
  const killGroup = opts.killProcessGroup ?? defaultKillProcessGroup;
  const maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrentRuns));
  const runningChecks = new Set<string>();
  const waiters: Array<() => void> = [];
  let activeRuns = 0;

  async function acquireSlot(): Promise<void> {
    if (activeRuns < maxConcurrent) {
      activeRuns++;
      return;
    }
    // The releasing run hands its slot directly to the next waiter.
    await new Promise<void>((resolveWaiter) => waiters.push(resolveWaiter));
  }

  function releaseSlot(): void {
    const next = waiters.shift();
    if (next) next();
    else activeRuns--;
  }

  function runProcess(cwd: string, args: string[]): Promise<ProcessOutcome> {
    return new Promise((resolveOutcome) => {
      const stdout = new TailBuffer(OUTPUT_CAP_BYTES);
      const stderr = new TailBuffer(OUTPUT_CAP_BYTES);
      let timedOut = false;
      let settled = false;
      let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let spawnError: Error | null = null;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(graceTimer);
        resolveOutcome({
          code: exitInfo?.code ?? null,
          signal: exitInfo?.signal ?? null,
          timedOut,
          spawnError,
          stdout: stdout.toString(),
          stderr: stderr.toString(),
        });
      };

      const childEnv: NodeJS.ProcessEnv = { ...process.env, CI: '1', NO_COLOR: '1' };
      delete childEnv.ADMIN_PASSWORD;
      delete childEnv.DATABASE_URL;

      let child: ChildProcess;
      try {
        child = spawnFn(process.execPath, args, {
          cwd,
          env: childEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        spawnError = error instanceof Error ? error : new Error(String(error));
        finish();
        return;
      }

      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

      child.on('error', (error: Error) => {
        spawnError = error;
        // A failed spawn never emits exit; a kill error after spawn is followed by exit/close.
        if (child.pid === undefined || exitInfo === null) finish();
      });
      child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        exitInfo = { code, signal };
        // A grandchild that escaped the group could hold stdio open forever.
        graceTimer ??= setTimeout(finish, CLOSE_GRACE_MS);
      });
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        exitInfo ??= { code, signal };
        finish();
      });

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        const pid = child.pid;
        try {
          if (pid === undefined) throw new Error('child has no pid');
          killGroup(pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        // If even the kill doesn't produce exit/close, don't hang the run.
        graceTimer ??= setTimeout(finish, CLOSE_GRACE_MS);
      }, opts.runTimeoutMs);
    });
  }

  async function runCheck(check: Check, runId: string, noCache: boolean): Promise<ExecutionResult> {
    const started = Date.now();
    const checkDir = resolve(opts.dataDir, 'checks', check.id);
    const outputDir = join(checkDir, OUTPUT_DIR);
    const reportPath = join(outputDir, REPORT_FILE);
    const resultsDir = join(outputDir, RESULTS_DIR);
    const runDir = resolve(opts.dataDir, 'runs', runId);

    try {
      const install = locateE2E();
      await mkdir(checkDir, { recursive: true });
      await writeFile(join(checkDir, CONFIG_FILE), generateE2EConfig(check, opts.ai));
      await writeFile(join(checkDir, TEST_FILE), generateE2ETest(check));
      await ensureNodeModulesLink(checkDir, install.nodeModules);
      // Clear the previous run's output so it can't be mistaken for this run's.
      // The replay cache (`.e2e/cache`) is deliberately left alone.
      await rm(reportPath, { force: true });
      await rm(resultsDir, { recursive: true, force: true });

      const args = [install.cliPath, 'run', TEST_FILE];
      if (noCache) args.push('--no-cache');
      const outcome = await runProcess(checkDir, args);

      const reportJson = outcome.timedOut ? null : await readReport(reportPath);
      await mkdir(runDir, { recursive: true });
      let artifacts: string[] = [];
      try {
        await cp(resultsDir, runDir, { recursive: true });
        artifacts = await listFiles(runDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }

      const base = { durationMs: Date.now() - started, reportJson, artifacts, stdout: outcome.stdout, stderr: outcome.stderr };

      if (outcome.timedOut) {
        return {
          ...base,
          status: 'timeout',
          errorMessage: `Run timed out: exceeded RUN_TIMEOUT_MS (${opts.runTimeoutMs} ms) and was killed`,
        };
      }
      if (outcome.spawnError && outcome.code === null) {
        return { ...base, status: 'failed', errorMessage: `Failed to start e2e: ${outcome.spawnError.message}` };
      }
      const outputTail = tail(outcome.stderr) || tail(outcome.stdout);
      const exitText = outcome.code !== null ? `exit code ${outcome.code}` : `signal ${outcome.signal ?? 'unknown'}`;
      if (reportJson === null) {
        return {
          ...base,
          status: 'failed',
          errorMessage: `e2e run ended with ${exitText} without writing ${OUTPUT_DIR}/${REPORT_FILE}${outputTail ? `\n${outputTail}` : ''}`,
        };
      }
      if (outcome.code !== 0) {
        return { ...base, status: 'failed', errorMessage: outputTail || `e2e run ended with ${exitText}` };
      }
      return { ...base, status: 'passed', errorMessage: null };
    } catch (error) {
      return {
        status: 'failed',
        durationMs: Date.now() - started,
        errorMessage: `Executor error: ${error instanceof Error ? error.message : String(error)}`,
        reportJson: null,
        artifacts: [],
        stdout: '',
        stderr: '',
      };
    }
  }

  return {
    async executeCheck(check, runId, runOpts) {
      if (runningChecks.has(check.id)) {
        return {
          status: 'skipped',
          durationMs: 0,
          errorMessage: 'Check is already running',
          reportJson: null,
          artifacts: [],
          stdout: '',
          stderr: '',
        };
      }
      // Claimed synchronously, before any await, so overlapping calls see it.
      runningChecks.add(check.id);
      try {
        await acquireSlot();
        try {
          return await runCheck(check, runId, runOpts?.noCache === true);
        } finally {
          releaseSlot();
        }
      } finally {
        runningChecks.delete(check.id);
      }
    },
    isCheckRunning(checkId) {
      return runningChecks.has(checkId);
    },
  };
}
