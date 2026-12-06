import { expect, test } from 'vitest';
import type { z } from 'zod';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { controllerExecutionActionSchema, controllerSavedIdentity } from '@malm/eval-contracts';

const scope = {
  org_id: '82000000-0000-4000-8000-000000000001',
  evaluation_id: '82000000-0000-4000-8000-000000000002',
  execution_id: '82000000-0000-4000-8000-000000000003',
  request_id: '82000000-0000-4000-8000-000000000004',
  controller_id: '82000000-0000-4000-8000-000000000005',
  action_revision: 1,
};

const resources = {
  concurrency: 1,
  cpu_millis: 2500,
  memory_mib: 2816,
  disk_mib: 256,
  pids: 256,
  timeout_seconds: 0,
  model_calls: 0,
  model_tokens: 0,
};

type Action = z.infer<typeof controllerExecutionActionSchema>;

const savedAction = (value: Record<string, unknown>): Action =>
  controllerExecutionActionSchema.parse({
    protocol: 'controller_execution_action_v1',
    phase: 'saved',
    state: 'claimed',
    scope,
    artifact_sha256: 'a'.repeat(64),
    resources,
    saved: { active: false },
    lease_expires_at: '2026-11-21T00:00:00.000Z',
    ...value,
  });

const scopeId = canonicalJson(toJsonValue(scope)).hash.slice(0, 32);

test('a manual saved action keeps the scope identity', () => {
  expect(controllerSavedIdentity(savedAction({}))).toStrictEqual({
    id: scopeId,
    unit: `malm-saved-grade-${scopeId}`,
  });
});

test('automatic reviews are deterministic and distinct from their siblings', () => {
  const first = savedAction({ automatic_trial_id: 'scenario-0-coding-agent-0-repeat-1' });
  const sibling = savedAction({ automatic_trial_id: 'scenario-0-coding-agent-0-repeat-2' });
  const recovered = savedAction({
    automatic_trial_id: 'scenario-0-coding-agent-0-repeat-1',
    state: 'unknown',
    resources: { ...resources, cpu_millis: 2000, memory_mib: 2048 },
    lease_expires_at: '2026-11-22T00:00:00.000Z',
  });
  expect(controllerSavedIdentity(first)).toStrictEqual(controllerSavedIdentity(recovered));
  expect(controllerSavedIdentity(first).id).not.toBe(controllerSavedIdentity(sibling).id);
  expect(controllerSavedIdentity(first).unit).not.toBe(controllerSavedIdentity(sibling).unit);
  expect(controllerSavedIdentity(first).unit).not.toBe(`malm-saved-grade-${scopeId}`);
});
