import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateE2EConfig, generateE2ETest } from '../src/runner/generator.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

describe('generateE2EConfig', () => {
  it('selects check.e2e.ts at the project root as the test file (default glob is tests/**/*.e2e.ts)', () => {
    const out = generateE2EConfig({ targetUrl: 'https://example.com' }, null);

    expect(out).toContain("tests: ['check.e2e.ts'],");
  });

  it('emits openai config with @ai-sdk/openai import and constructed model', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com/app' },
      { provider: 'openai', model: 'gpt-6-luna' },
    );

    expect(out).toContain("import type { E2EConfig } from 'e2e';");
    expect(out).toContain("import { web } from '@e2e-dev/web';");
    expect(out).toContain("import { openai } from '@ai-sdk/openai';");
    expect(out).toContain(JSON.stringify('https://example.com/app'));
    expect(out).toContain(`openai(${JSON.stringify('gpt-6-luna')})`);
    expect(out).toContain('agents:');
    expect(out).toContain('default:');
    expect(out).toContain('satisfies E2EConfig');
  });

  it('emits anthropic config with @ai-sdk/anthropic import and constructed model', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      { provider: 'anthropic', model: 'claude-haiku-5-5' },
    );

    expect(out).toContain("import { anthropic } from '@ai-sdk/anthropic';");
    expect(out).toContain(`anthropic(${JSON.stringify('claude-haiku-5-5')})`);
    expect(out).not.toContain('@ai-sdk/openai');
    expect(out).not.toContain("from 'ai'");
  });

  it('emits gateway config with ai import and constructed model', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      { provider: 'gateway', model: 'openai/gpt-6-luna-fast' },
    );

    expect(out).toContain("import { gateway } from 'ai';");
    expect(out).toContain(`gateway(${JSON.stringify('openai/gpt-6-luna-fast')})`);
    expect(out).not.toContain('@ai-sdk/');
  });

  it('emits openrouter config with @openrouter/ai-sdk-provider import', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      { provider: 'openrouter', model: 'openai/gpt-6-luna-fast' },
    );

    expect(out).toContain("import { openrouter } from '@openrouter/ai-sdk-provider';");
    expect(out).toContain(`openrouter(${JSON.stringify('openai/gpt-6-luna-fast')})`);
  });

  it('emits google config with @ai-sdk/google import', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      { provider: 'google', model: 'gemini-3.8-flash' },
    );

    expect(out).toContain("import { google } from '@ai-sdk/google';");
    expect(out).toContain(`google(${JSON.stringify('gemini-3.8-flash')})`);
  });

  it('emits xai config with @ai-sdk/xai import', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      { provider: 'xai', model: 'grok-4.7' },
    );

    expect(out).toContain("import { xai } from '@ai-sdk/xai';");
    expect(out).toContain(`xai(${JSON.stringify('grok-4.7')})`);
  });

  it('emits openai-compatible config with @ai-sdk/openai-compatible and baseURL', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      {
        provider: 'openai-compatible',
        model: 'gpt-6-luna',
        baseUrl: 'https://llm.example.com/v1',
      },
    );

    expect(out).toContain("import { createOpenAICompatible } from '@ai-sdk/openai-compatible';");
    expect(out).toContain(`baseURL: ${JSON.stringify('https://llm.example.com/v1')}`);
    expect(out).toContain('supportsStructuredOutputs: true');
    expect(out).toContain('process.env.OPENAI_COMPATIBLE_API_KEY');
    expect(out).toContain(`.chatModel(${JSON.stringify('gpt-6-luna')})`);
  });

  it('omits agents and AI imports when ai is null', () => {
    const out = generateE2EConfig(
      { targetUrl: 'https://example.com' },
      null,
    );

    expect(out).toContain("import type { E2EConfig } from 'e2e';");
    expect(out).toContain("import { web } from '@e2e-dev/web';");
    expect(out).toContain(JSON.stringify('https://example.com'));
    expect(out).not.toContain('agents');
    expect(out).not.toContain('@ai-sdk');
    expect(out).not.toContain('gateway');
    expect(out).not.toContain("from 'ai'");
  });

  it('safely serializes targetUrl and model with quotes, backticks, template expressions, and newlines', () => {
    const trickyUrl = 'https://example.com/?q=`${process.env.SECRET}`&\'"\nnext';
    const trickyModel = 'model-`tick`-${process.env.SECRET}';
    const out = generateE2EConfig(
      { targetUrl: trickyUrl },
      { provider: 'openai', model: trickyModel },
    );

    expect(out).toContain(`app: { url: ${JSON.stringify(trickyUrl)} }`);
    expect(out).toContain(`openai(${JSON.stringify(trickyModel)})`);

    const withoutLiterals = out
      .replaceAll(JSON.stringify(trickyUrl), '<URL>')
      .replaceAll(JSON.stringify(trickyModel), '<MODEL>');
    expect(withoutLiterals).not.toContain('`');
    expect(withoutLiterals).not.toContain('${process.env');
  });
});

describe('generateE2ETest', () => {
  it('emits steps mode test with app.open and ordered agent.act / agent.assert calls', () => {
    const out = generateE2ETest({
      name: 'Sign in flow',
      mode: 'steps',
      steps: [
        { type: 'act', text: 'Click Sign in' },
        { type: 'act', text: 'Submit credentials' },
        { type: 'assert', text: 'Dashboard heading is visible' },
      ],
      script: '// ignored in steps mode',
    });

    expect(out).toContain("import { test } from '@e2e-dev/web';");
    expect(out).toContain(`test(${JSON.stringify('Sign in flow')}, async ({ app, agent }) => {`);

    const openIdx = out.indexOf("await app.open('/');");
    const step1Idx = out.indexOf(`await agent.act(${JSON.stringify('Click Sign in')});`);
    const step2Idx = out.indexOf(`await agent.act(${JSON.stringify('Submit credentials')});`);
    const step3Idx = out.indexOf(`await agent.assert(${JSON.stringify('Dashboard heading is visible')});`);

    expect(openIdx).toBeGreaterThan(-1);
    expect(step1Idx).toBeGreaterThan(openIdx);
    expect(step2Idx).toBeGreaterThan(step1Idx);
    expect(step3Idx).toBeGreaterThan(step2Idx);
  });

  it('handles empty steps array in steps mode', () => {
    const out = generateE2ETest({
      name: 'Open only',
      mode: 'steps',
      steps: [],
      script: '',
    });

    expect(out).toContain("import { test } from '@e2e-dev/web';");
    expect(out).toContain(`test(${JSON.stringify('Open only')}, async ({ app, agent }) => {`);
    expect(out).toContain("await app.open('/');");
  });

  it('escapes tricky step text and test name via JSON.stringify without raw template interpolation', () => {
    const tricky = 'it\'s "quoted" `tick` ${process.env.SECRET}\nnext';
    const out = generateE2ETest({
      name: tricky,
      mode: 'steps',
      steps: [
        { type: 'act', text: tricky },
        { type: 'assert', text: tricky },
      ],
      script: '',
    });

    expect(out).toContain(`test(${JSON.stringify(tricky)},`);
    expect(out).toContain(`await agent.act(${JSON.stringify(tricky)});`);
    expect(out).toContain(`await agent.assert(${JSON.stringify(tricky)});`);

    const withoutLiterals = out.replaceAll(JSON.stringify(tricky), '<LITERAL>');
    expect(withoutLiterals).not.toContain('${process.env');
    expect(withoutLiterals).not.toContain('`');
    expect(withoutLiterals).not.toContain('SECRET');
  });

  it('returns script verbatim in script mode', () => {
    const rawScript = [
      "import { expect, test } from 'e2e';",
      "test('custom', async ({ app }) => {",
      "  await app.open('/health');",
      '});',
      '',
    ].join('\n');

    const out = generateE2ETest({
      name: 'Custom script',
      mode: 'script',
      steps: [{ type: 'act', text: 'ignored' }],
      script: rawScript,
    });

    expect(out).toBe(rawScript);
  });

  it('type-checks generated e2e.config.ts (all providers + null) and check.e2e.ts against installed e2e packages', () => {
    const tmpBase = join(repoRoot, 'tests', '.tmp');
    mkdirSync(tmpBase, { recursive: true });
    const dir = mkdtempSync(join(tmpBase, 'typecheck-'));

    try {
      const files: Record<string, string> = {
        'e2e.gateway.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          { provider: 'gateway', model: 'openai/gpt-6-luna-fast' },
        ),
        'e2e.openai.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          { provider: 'openai', model: 'gpt-6-luna' },
        ),
        'e2e.anthropic.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          { provider: 'anthropic', model: 'claude-haiku-5-5' },
        ),
        'e2e.openrouter.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          { provider: 'openrouter', model: 'openai/gpt-6-luna-fast' },
        ),
        'e2e.google.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          { provider: 'google', model: 'gemini-3.8-flash' },
        ),
        'e2e.xai.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          { provider: 'xai', model: 'grok-4.7' },
        ),
        'e2e.openai-compatible.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          {
            provider: 'openai-compatible',
            model: 'gpt-6-luna',
            baseUrl: 'https://llm.example.com/v1',
          },
        ),
        'e2e.no-ai.config.ts': generateE2EConfig(
          { targetUrl: 'https://example.com' },
          null,
        ),
        'check.e2e.ts': generateE2ETest({
          name: 'it\'s "quoted" `tick` ${process.env.SECRET}\nnext',
          mode: 'steps',
          steps: [
            { type: 'act', text: 'click the login button' },
            { type: 'assert', text: 'the welcome banner is visible' },
          ],
          script: '',
        }),
        'tsconfig.json': JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2023',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              noEmit: true,
              skipLibCheck: true,
              types: ['node'],
            },
            include: ['./*.ts'],
          },
          null,
          2,
        ),
      };

      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(dir, name), content, 'utf8');
      }

      const tscBin = join(repoRoot, 'node_modules', '.bin', 'tsc');
      execFileSync(tscBin, ['--noEmit', '-p', join(dir, 'tsconfig.json')], {
        cwd: dir,
        encoding: 'utf8',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
