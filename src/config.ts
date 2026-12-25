export type AiProvider = 'openai' | 'anthropic' | 'gateway';

export type ResolvedAi = {
  provider: AiProvider;
  model: string;
};

export interface AppConfig {
  port: number;
  databaseUrl: string;
  adminPassword: string;
  dataDir: string;
  ai: ResolvedAi | null;
  runTimeoutMs: number;
  maxConcurrentRuns: number;
  maxRunsPerCheck: number;
  appBaseUrl?: string;
}

/**
 * Default model IDs per AI provider.
 * - openai: `gpt-6-luna` (recommended in e2e docs for @ai-sdk/openai)
 * - anthropic: `claude-haiku-5-5` (fast/cost-effective tier in @ai-sdk/anthropic with forcedToolUse support)
 * - gateway: `openai/gpt-6-luna-fast` (default in `e2e init` for Vercel AI Gateway)
 */
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  openai: 'gpt-6-luna',
  anthropic: 'claude-haiku-5-5',
  gateway: 'openai/gpt-6-luna-fast',
};

const PROVIDER_KEY_ENV: Record<AiProvider, string> = {
  gateway: 'AI_GATEWAY_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
};

const AUTO_DETECTION_ORDER: readonly AiProvider[] = [
  'gateway',
  'anthropic',
  'openai',
];

function readEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value === '' ? undefined : value;
}

function isAiProvider(value: string): value is AiProvider {
  return value === 'openai' || value === 'anthropic' || value === 'gateway';
}

function parsePositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  max?: number,
): number {
  const raw = readEnv(env, key);
  if (raw === undefined) {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${key}: "${raw}". Expected a positive integer.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || (max !== undefined && parsed > max)) {
    throw new Error(`Invalid ${key}: "${raw}". Expected a positive integer${max !== undefined ? ` <= ${max}` : ''}.`);
  }
  return parsed;
}

/**
 * Resolves the AI provider and model from environment variables.
 * Returns null when AI_PROVIDER is 'auto' (or unset) and no AI key is configured.
 */
export function resolveAi(env: NodeJS.ProcessEnv): ResolvedAi | null {
  const rawProvider = readEnv(env, 'AI_PROVIDER') ?? 'auto';
  const modelOverride = readEnv(env, 'AI_MODEL');

  if (rawProvider === 'auto') {
    for (const provider of AUTO_DETECTION_ORDER) {
      if (readEnv(env, PROVIDER_KEY_ENV[provider]) !== undefined) {
        return {
          provider,
          model: modelOverride ?? DEFAULT_MODELS[provider],
        };
      }
    }
    return null;
  }

  if (!isAiProvider(rawProvider)) {
    throw new Error(
      `Invalid AI_PROVIDER: "${rawProvider}". Expected one of: auto, openai, anthropic, gateway.`,
    );
  }

  const requiredKey = PROVIDER_KEY_ENV[rawProvider];
  if (readEnv(env, requiredKey) === undefined) {
    throw new Error(`AI_PROVIDER=${rawProvider} but ${requiredKey} is not set.`);
  }

  return {
    provider: rawProvider,
    model: modelOverride ?? DEFAULT_MODELS[rawProvider],
  };
}

/**
 * Loads and validates application configuration from environment variables.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = readEnv(env, 'DATABASE_URL');
  if (databaseUrl === undefined) {
    throw new Error('Missing required environment variable: DATABASE_URL');
  }

  const adminPassword = readEnv(env, 'ADMIN_PASSWORD');
  if (adminPassword === undefined) {
    throw new Error('Missing required environment variable: ADMIN_PASSWORD');
  }

  return {
    port: parsePositiveInt(env, 'PORT', 3000, 65535),
    databaseUrl,
    adminPassword,
    dataDir: readEnv(env, 'DATA_DIR') ?? './data',
    ai: resolveAi(env),
    runTimeoutMs: parsePositiveInt(env, 'RUN_TIMEOUT_MS', 120000),
    maxConcurrentRuns: parsePositiveInt(env, 'MAX_CONCURRENT_RUNS', 2),
    maxRunsPerCheck: parsePositiveInt(env, 'MAX_RUNS_PER_CHECK', 50),
    appBaseUrl: readEnv(env, 'APP_BASE_URL'),
  };
}
