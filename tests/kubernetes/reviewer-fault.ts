import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { parseJson } from '@malm/contracts';
import {
  trialPodIdentitySchema,
  checkpointReferenceSchema,
  kubernetesReleaseProofSchema,
  type controllerActionClaimSchema,
} from '@malm/eval-contracts';
import type { Database } from '../../apps/api/src/database/connection.ts';
import type { z } from 'zod';
import type { verifyControllerSavedActions } from './saved-actions.ts';

const control = async (
  path: string,
  operation: 'interrupt' | 'held' | 'resume' | 'inspect',
  scope: z.infer<typeof controllerActionClaimSchema>,
) => {
  const pending = promisify(execFile)(
    'python3',
    [
      '-c',
      "import runpy,sys;runpy.run_path(sys.argv.pop(1),run_name='__main__')",
      'tests/kubernetes/fixtures/reviewer-fault.py',
      path,
      operation,
    ],
    { timeout: 240000, maxBuffer: 65536 },
  );
  pending.child.stdin?.end(JSON.stringify(scope));
  const response = await pending;
  const result = parseJson(response.stdout);
  expect.assert(result && typeof result === 'object' && !Array.isArray(result));
  return result;
};

export const interruptReviewer = async (
  input: Parameters<typeof verifyControllerSavedActions>[0],
  admin: Database,
  scope: z.infer<typeof controllerActionClaimSchema>,
) => {
  expect.assert(input.faultControl);
  const path = input.faultControl;
  const before = await control(path, input.resumeReceipt ? 'held' : 'interrupt', scope);
  const identity = trialPodIdentitySchema.parse(before['identity']);
  expect(before['node_unavailable']).toBe(true);
  expect(before['requests']).toBeGreaterThan(0);
  expect(before['requests']).toBeLessThanOrEqual(16);
  const deadline = Date.now() + 120000;
  let held;
  for (;;) {
    held = (
      await admin.execute(
        sql`SELECT state,checkpoint,reviewer->'identity' AS identity,reviewer->'release_proof' AS release_proof,model_budget->'in_flight'->>'state' AS model_state FROM malm.trial_actions WHERE org_id=${scope.org_id} AND execution_id=${scope.execution_id} AND request_id=${scope.request_id}`,
      )
    ).rows;
    if (
      held[0]?.['model_state'] === 'uncertain' &&
      (held[0]['state'] === 'unknown' ||
        (input.resumeReceipt && before['worker_resumed'] && held[0]['state'] === 'verified'))
    ) {
      break;
    }
    expect(held.length).toBe(1);
    expect(Date.now()).toBeLessThan(deadline);
    await delay(500);
  }
  expect.assert(held[0]);
  const verified = held[0]['state'] === 'verified';
  expect(held).toStrictEqual([
    {
      state: verified ? 'verified' : 'unknown',
      checkpoint: verified ? checkpointReferenceSchema.parse(held[0]['checkpoint']) : null,
      identity,
      release_proof:
        verified && held[0]['release_proof']
          ? kubernetesReleaseProofSchema.parse(held[0]['release_proof'])
          : null,
      model_state: 'uncertain',
    },
  ]);
  const cancellation = await input.cli(['execution', 'cancel', ...input.ids]);
  const resumed = before['worker_resumed']
    ? { same_node_uid: true, requests: before['requests'] }
    : await control(path, 'resume', scope);
  expect(resumed).toStrictEqual({ same_node_uid: true, requests: before['requests'] });
  return async () => {
    const after = await control(path, 'inspect', scope);
    expect(after['identity']).toStrictEqual(identity);
    expect(after['requests']).toBe(before['requests']);
    expect(after['partial_sha256']).toBe(before['partial_sha256']);
    return { before, held, cancellation, resumed, after };
  };
};
