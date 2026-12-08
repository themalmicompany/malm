import { expect, test } from 'vitest';
import type { EvalConfig } from '@malm/eval-contracts';
import { modelAccessBlockers } from './admission.ts';

const claude = (model: string): Pick<EvalConfig, 'agents'> => ({
  agents: [{ kind: 'claude', model, auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' } }],
});

test('blocks with AI_PROVIDER_MISSING when the server serves no models', () => {
  expect(modelAccessBlockers([], claude('claude-sonnet-5-5'))).toStrictEqual([
    {
      code: 'AI_PROVIDER_MISSING',
      message:
        'No AI provider credential is set for anthropic, so this server cannot run trials. Run malm ai-providers to add an API key or a Claude plan.',
    },
  ]);
});

test('blocks a model the gateway does not serve and names the served ones', () => {
  const blockers = modelAccessBlockers(['claude-sonnet-5-5'], claude('claude-opus-9'));
  expect(blockers.map((blocker) => blocker.code)).toStrictEqual(['MODEL_NOT_ALLOWED']);
  expect(blockers[0]?.message).toContain(
    'does not serve claude-opus-9. It serves: claude-sonnet-5-5',
  );
});

test('allows a served model, and skips the check when the server declares none', () => {
  expect(modelAccessBlockers(['claude-sonnet-5-5'], claude('claude-sonnet-5-5'))).toStrictEqual([]);
  expect(modelAccessBlockers(undefined, claude('claude-opus-9'))).toStrictEqual([]);
});
