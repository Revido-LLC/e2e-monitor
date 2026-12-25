export type AiProvider =
  | 'gateway'
  | 'openrouter'
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'xai'
  | 'openai-compatible';

export type ResolvedAi = {
  provider: AiProvider;
  model: string;
  baseUrl?: string;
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
 * - gateway: `openai/gpt-6-luna-fast` (default in `e2e init` for Vercel AI Gateway)
 * - openrouter: `openai/gpt-6-luna-fast` (default in `e2e init` for OpenRouter)
 * - anthropic: `claude-haiku-5-5` (fast/cost-effective tier in @ai-sdk/anthropic with forcedToolUse support)
 * - openai: `gpt-6-luna` (recommended in e2e docs for @ai-sdk/openai)
 * - google: `gemini-3.8-flash` (recommended in e2e docs for @ai-sdk/google)
 * - xai: `grok-4.7` (recommended in e2e docs for @ai-sdk/xai)
 * - openai-compatible: `gpt-6-luna` (default in `e2e init` for OpenAI-compatible endpoints)
 */
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  gateway: 'openai/gpt-6-luna-fast',
  openrouter: 'openai/gpt-6-luna-fast',
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
  google: 'gemini-3.8-flash',
  xai: 'grok-4.7',
  'openai-compatible': 'gpt-6-luna',
};

const PROVIDER_KEY_ENV: Record<AiProvider, string> = {
  gateway: 'AI_GATEWAY_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  xai: 'XAI_API_KEY',
  'openai-compatible': 'OPENAI_COMPATIBLE_BASE_URL',
};

const AUTO_DETECTION_ORDER: readonly AiProvider[] = [
  'gateway',
  'openrouter',
  'anthropic',
  'openai',
  'google',
  'xai',
  'openai-compatible',
];

function readEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value === '' ? undefined : value;
}

function isAiProvider(value: string): value is AiProvider {
  return (
    value === 'gateway' ||
    value === 'openrouter' ||
    value === 'anthropic' ||
    value === 'openai' ||
    value === 'google' ||
    value === 'xai' ||
    value === 'openai-compatible'
  );
}

function buildResolvedAi(
  provider: AiProvider,
  model: string,
  env: NodeJS.ProcessEnv,
): ResolvedAi {
  if (provider !== 'openai-compatible') {
    return { provider, model };
  }
  const baseUrl = readEnv(env, 'OPENAI_COMPATIBLE_BASE_URL');
  if (baseUrl === undefined) {
    throw new Error('AI_PROVIDER=openai-compatible but OPENAI_COMPATIBLE_BASE_URL is not set.');
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(
      `Invalid OPENAI_COMPATIBLE_BASE_URL: "${baseUrl}". Expected a valid http(s) URL.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid OPENAI_COMPATIBLE_BASE_URL: "${baseUrl}". Expected an http(s) URL.`,
    );
  }
  return { provider, model, baseUrl };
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
        return buildResolvedAi(provider, modelOverride ?? DEFAULT_MODELS[provider], env);
      }
    }
    return null;
  }

  if (!isAiProvider(rawProvider)) {
    throw new Error(
      `Invalid AI_PROVIDER: "${rawProvider}". Expected one of: auto, gateway, openrouter, anthropic, openai, google, xai, openai-compatible.`,
    );
  }

  const requiredKey = PROVIDER_KEY_ENV[rawProvider];
  if (readEnv(env, requiredKey) === undefined) {
    throw new Error(`AI_PROVIDER=${rawProvider} but ${requiredKey} is not set.`);
  }

  return buildResolvedAi(rawProvider, modelOverride ?? DEFAULT_MODELS[rawProvider], env);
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
