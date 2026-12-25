import { describe, expect, it } from 'vitest';
import { DEFAULT_MODELS, loadConfig, resolveAi } from '../src/config.js';
import { getVersions } from '../src/version.js';

const baseEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/e2e_monitor',
  ADMIN_PASSWORD: 'super-secret-password',
};

describe('loadConfig', () => {
  it('uses sensible defaults when optional env vars are omitted or empty', () => {
    const config = loadConfig({
      ...baseEnv,
      PORT: '',
      DATA_DIR: '',
      AI_PROVIDER: '',
      AI_MODEL: '',
      RUN_TIMEOUT_MS: '',
      MAX_CONCURRENT_RUNS: '',
      MAX_RUNS_PER_CHECK: '',
      APP_BASE_URL: '',
    });

    expect(config).toEqual({
      port: 3000,
      databaseUrl: baseEnv.DATABASE_URL,
      adminPassword: baseEnv.ADMIN_PASSWORD,
      dataDir: './data',
      ai: null,
      runTimeoutMs: 120000,
      maxConcurrentRuns: 2,
      maxRunsPerCheck: 50,
      appBaseUrl: undefined,
    });
  });

  it('parses valid overrides including appBaseUrl', () => {
    const config = loadConfig({
      ...baseEnv,
      PORT: '8080',
      DATA_DIR: '/data',
      RUN_TIMEOUT_MS: '60000',
      MAX_CONCURRENT_RUNS: '4',
      MAX_RUNS_PER_CHECK: '100',
      APP_BASE_URL: 'https://monitor.example.com',
      OPENAI_API_KEY: 'sk-test',
    });

    expect(config).toEqual({
      port: 8080,
      databaseUrl: baseEnv.DATABASE_URL,
      adminPassword: baseEnv.ADMIN_PASSWORD,
      dataDir: '/data',
      ai: { provider: 'openai', model: DEFAULT_MODELS.openai },
      runTimeoutMs: 60000,
      maxConcurrentRuns: 4,
      maxRunsPerCheck: 100,
      appBaseUrl: 'https://monitor.example.com',
    });
  });

  it('throws when DATABASE_URL is missing or empty', () => {
    expect(() => loadConfig({ ADMIN_PASSWORD: 'secret' })).toThrow(/DATABASE_URL/);
    expect(() =>
      loadConfig({ DATABASE_URL: '', ADMIN_PASSWORD: 'secret' }),
    ).toThrow(/DATABASE_URL/);
  });

  it('throws when ADMIN_PASSWORD is missing or empty', () => {
    expect(() => loadConfig({ DATABASE_URL: baseEnv.DATABASE_URL })).toThrow(
      /ADMIN_PASSWORD/,
    );
    expect(() =>
      loadConfig({ DATABASE_URL: baseEnv.DATABASE_URL, ADMIN_PASSWORD: '' }),
    ).toThrow(/ADMIN_PASSWORD/);
  });

  it('throws on invalid AI_PROVIDER', () => {
    expect(() =>
      loadConfig({ ...baseEnv, AI_PROVIDER: 'bedrock' }),
    ).toThrow(/AI_PROVIDER/);
  });

  it('auto-detects openrouter, google, xai, and openai-compatible', () => {
    expect(resolveAi({ OPENROUTER_API_KEY: 'sk-or' })).toEqual({
      provider: 'openrouter',
      model: DEFAULT_MODELS.openrouter,
    });
    expect(resolveAi({ GOOGLE_GENERATIVE_AI_API_KEY: 'sk-google' })).toEqual({
      provider: 'google',
      model: DEFAULT_MODELS.google,
    });
    expect(resolveAi({ XAI_API_KEY: 'sk-xai' })).toEqual({
      provider: 'xai',
      model: DEFAULT_MODELS.xai,
    });
    expect(
      resolveAi({ OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example.com/v1' }),
    ).toEqual({
      provider: 'openai-compatible',
      model: DEFAULT_MODELS['openai-compatible'],
      baseUrl: 'https://llm.example.com/v1',
    });
  });

  it('prefers openrouter over anthropic when both keys are set', () => {
    expect(
      resolveAi({
        OPENROUTER_API_KEY: 'sk-or',
        ANTHROPIC_API_KEY: 'sk-ant',
        OPENAI_API_KEY: 'sk-openai',
      }),
    ).toEqual({
      provider: 'openrouter',
      model: DEFAULT_MODELS.openrouter,
    });
  });

  it('respects full auto-detection priority order', () => {
    expect(
      resolveAi({
        OPENAI_API_KEY: 'sk-openai',
        GOOGLE_GENERATIVE_AI_API_KEY: 'sk-google',
        XAI_API_KEY: 'sk-xai',
        OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example.com/v1',
      }),
    ).toEqual({ provider: 'openai', model: DEFAULT_MODELS.openai });

    expect(
      resolveAi({
        GOOGLE_GENERATIVE_AI_API_KEY: 'sk-google',
        XAI_API_KEY: 'sk-xai',
        OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example.com/v1',
      }),
    ).toEqual({ provider: 'google', model: DEFAULT_MODELS.google });

    expect(
      resolveAi({
        XAI_API_KEY: 'sk-xai',
        OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example.com/v1',
      }),
    ).toEqual({ provider: 'xai', model: DEFAULT_MODELS.xai });
  });

  it('throws on invalid OPENAI_COMPATIBLE_BASE_URL', () => {
    expect(() =>
      resolveAi({ OPENAI_COMPATIBLE_BASE_URL: 'not-a-url' }),
    ).toThrow(/OPENAI_COMPATIBLE_BASE_URL/);
    expect(() =>
      resolveAi({ OPENAI_COMPATIBLE_BASE_URL: 'ftp://example.com/v1' }),
    ).toThrow(/OPENAI_COMPATIBLE_BASE_URL/);
    expect(() =>
      resolveAi({ AI_PROVIDER: 'openai-compatible' }),
    ).toThrow(/OPENAI_COMPATIBLE_BASE_URL/);
  });

  it('throws when MAX_CONCURRENT_RUNS is 0 or invalid', () => {
    expect(() =>
      loadConfig({ ...baseEnv, MAX_CONCURRENT_RUNS: '0' }),
    ).toThrow(/MAX_CONCURRENT_RUNS/);
    expect(() =>
      loadConfig({ ...baseEnv, MAX_CONCURRENT_RUNS: '-1' }),
    ).toThrow(/MAX_CONCURRENT_RUNS/);
    expect(() =>
      loadConfig({ ...baseEnv, MAX_CONCURRENT_RUNS: 'abc' }),
    ).toThrow(/MAX_CONCURRENT_RUNS/);
  });
});

describe('resolveAi', () => {
  it('returns null when no AI keys are set (or empty strings)', () => {
    expect(resolveAi({})).toBeNull();
    expect(
      resolveAi({
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
        AI_GATEWAY_API_KEY: '',
      }),
    ).toBeNull();
  });

  it('auto-detects openai when only OPENAI_API_KEY is set', () => {
    expect(resolveAi({ OPENAI_API_KEY: 'sk-openai' })).toEqual({
      provider: 'openai',
      model: DEFAULT_MODELS.openai,
    });
  });

  it('auto-detects anthropic when only ANTHROPIC_API_KEY is set', () => {
    expect(resolveAi({ ANTHROPIC_API_KEY: 'sk-ant' })).toEqual({
      provider: 'anthropic',
      model: DEFAULT_MODELS.anthropic,
    });
  });

  it('auto-detects gateway when all three keys are set', () => {
    expect(
      resolveAi({
        OPENAI_API_KEY: 'sk-openai',
        ANTHROPIC_API_KEY: 'sk-ant',
        AI_GATEWAY_API_KEY: 'sk-gw',
      }),
    ).toEqual({
      provider: 'gateway',
      model: DEFAULT_MODELS.gateway,
    });
  });

  it('prefers anthropic over openai when both keys are set', () => {
    expect(
      resolveAi({
        OPENAI_API_KEY: 'sk-openai',
        ANTHROPIC_API_KEY: 'sk-ant',
      }),
    ).toEqual({
      provider: 'anthropic',
      model: DEFAULT_MODELS.anthropic,
    });
  });

  it('respects explicit AI_PROVIDER=openai even when all keys are set', () => {
    expect(
      resolveAi({
        AI_PROVIDER: 'openai',
        OPENAI_API_KEY: 'sk-openai',
        ANTHROPIC_API_KEY: 'sk-ant',
        AI_GATEWAY_API_KEY: 'sk-gw',
      }),
    ).toEqual({
      provider: 'openai',
      model: DEFAULT_MODELS.openai,
    });
  });

  it('allows AI_MODEL to override the default model', () => {
    expect(
      resolveAi({
        OPENAI_API_KEY: 'sk-openai',
        AI_MODEL: 'x',
      }),
    ).toEqual({
      provider: 'openai',
      model: 'x',
    });
  });

  it('throws when explicit AI_PROVIDER lacks its matching key', () => {
    expect(() =>
      resolveAi({
        AI_PROVIDER: 'anthropic',
        OPENAI_API_KEY: 'sk-openai',
      }),
    ).toThrow(/AI_PROVIDER=anthropic.*ANTHROPIC_API_KEY/);
  });

  it('throws on invalid AI_PROVIDER', () => {
    expect(() => resolveAi({ AI_PROVIDER: 'invalid' })).toThrow(/AI_PROVIDER/);
  });
});

describe('getVersions', () => {
  it('returns appVersion and valid semver e2eVersion', () => {
    const versions = getVersions();
    expect(versions.appVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(versions.e2eVersion).toMatch(/^\d+\.\d+\.\d+/);
  });
});
