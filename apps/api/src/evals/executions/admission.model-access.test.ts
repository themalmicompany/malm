import { expect, test } from 'vitest';
import type { EvalConfig } from '@malm/eval-contracts';
import { modelAccessBlockers } from './admission.ts';

const claude = (model: string): Pick<EvalConfig, 'agents'> => ({
  agents: [{ kind: 'claude', model, auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' } }],
});

test('blocks when the server declares no gateway models', () => {
  const blockers = modelAccessBlockers([], claude('claude-sonnet-5-5'));
  expect(blockers.map((blocker) => blocker.code)).toStrictEqual(['MODEL_ACCESS_UNAVAILABLE']);
  expect(blockers[0]?.message).toContain('no trial controller or model gateway');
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
