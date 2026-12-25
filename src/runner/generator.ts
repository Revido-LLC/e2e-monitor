import type { AiProvider, ResolvedAi } from '../config.js';
import type { Check, CheckStep } from '../db/checks.js';

const AI_PROVIDER_IMPORTS: Record<Exclude<AiProvider, 'openai-compatible'>, { fn: string; pkg: string }> = {
  gateway: { fn: 'gateway', pkg: 'ai' },
  openrouter: { fn: 'openrouter', pkg: '@openrouter/ai-sdk-provider' },
  anthropic: { fn: 'anthropic', pkg: '@ai-sdk/anthropic' },
  openai: { fn: 'openai', pkg: '@ai-sdk/openai' },
  google: { fn: 'google', pkg: '@ai-sdk/google' },
  xai: { fn: 'xai', pkg: '@ai-sdk/xai' },
};

const STEP_METHODS: Record<CheckStep['type'], 'act' | 'assert'> = {
  act: 'act',
  assert: 'assert',
};

/**
 * Generates an `e2e.config.ts` file for a synthetic check target and optional AI provider.
 */
export function generateE2EConfig(
  check: Pick<Check, 'targetUrl'>,
  ai: ResolvedAi | null,
): string {
  const imports = [
    "import type { E2EConfig } from 'e2e';",
    "import { web } from '@e2e-dev/web';",
  ];

  const configEntries = [
    // The executor writes the test next to the config; the default glob is `tests/**/*.e2e.ts`.
    "  tests: ['check.e2e.ts'],",
    '  targets: [',
    '    {',
    "      name: 'web',",
    '      engine: web(),',
    `      app: { url: ${JSON.stringify(check.targetUrl)} },`,
    '    },',
    '  ],',
  ];

  if (ai !== null) {
    if (ai.provider === 'openai-compatible') {
      imports.push("import { createOpenAICompatible } from '@ai-sdk/openai-compatible';");
      configEntries.push(
        '  agents: {',
        '    default: {',
        '      model: createOpenAICompatible({',
        "        name: 'openai-compatible',",
        `        baseURL: ${JSON.stringify(ai.baseUrl)},`,
        '        supportsStructuredOutputs: true,',
        '        ...(process.env.OPENAI_COMPATIBLE_API_KEY ? { apiKey: process.env.OPENAI_COMPATIBLE_API_KEY } : {}),',
        `      }).chatModel(${JSON.stringify(ai.model)}),`,
        '    },',
        '  },',
      );
    } else {
      const provider = AI_PROVIDER_IMPORTS[ai.provider];
      imports.push(`import { ${provider.fn} } from '${provider.pkg}';`);
      configEntries.push(
        '  agents: {',
        `    default: { model: ${provider.fn}(${JSON.stringify(ai.model)}) },`,
        '  },',
      );
    }
  }

  return [
    ...imports,
    '',
    'export default {',
    ...configEntries,
    '} satisfies E2EConfig;',
    '',
  ].join('\n');
}

/**
 * Generates a `check.e2e.ts` test file for a check in either `steps` or `script` mode.
 */
export function generateE2ETest(
  check: Pick<Check, 'name' | 'mode' | 'steps' | 'script'>,
): string {
  if (check.mode === 'script') {
    return check.script;
  }

  const bodyLines = ["  await app.open('/');"];
  for (const step of check.steps) {
    const method = STEP_METHODS[step.type];
    bodyLines.push(`  await agent.${method}(${JSON.stringify(step.text)});`);
  }

  return [
    "import { test } from '@e2e-dev/web';",
    '',
    `test(${JSON.stringify(check.name)}, async ({ app, agent }) => {`,
    ...bodyLines,
    '});',
    '',
  ].join('\n');
}
