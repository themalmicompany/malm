import { join } from 'node:path';
import { expect } from 'vitest';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import type { Database } from '../../../apps/api/src/database/connection.ts';
import {
  controllerPreparationRequest,
  controllerPreparationResources,
  preparationOptionsFromRequest,
  type controllerActionClaimSchema,
  type hostedEvalConfigSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { controllerPreparationPodName } from '../../../apps/api/src/evals/executions/controller/actions/preparation-pod.ts';
import { candidate } from '../../../apps/evals/src/execution/rerun.fixture.ts';
import {
  claimControllerPreparation,
  commitControllerPreparation,
  requestControllerPreparation,
} from '../../../apps/api/src/evals/executions/controller/actions/preparation.ts';

const now = () => new Date().toISOString();
const hash = (value: object) => canonicalJson(toJsonValue(value)).hash;
export const coreFlowArtifact = sha256(Buffer.from('core-flow-local-runtime'));
export const prepareFixtureExecution = async (
  controller: Database,
  preparation: z.infer<typeof controllerActionClaimSchema>,
  {
    config,
    inputSha,
    artifact = coreFlowArtifact,
  }: { config: z.infer<typeof hostedEvalConfigSchema>; inputSha: string; artifact?: string },
) => {
  const action = await claimControllerPreparation(controller, preparation, {
    artifact,
    resources: controllerPreparationResources,
  });
  expect.assert(action);
  const request = controllerPreparationRequest(preparation, config, inputSha, action.resources);
  const options = preparationOptionsFromRequest(request);
  expect(
    await requestControllerPreparation(controller, preparation, { fingerprint: hash(request) }),
  ).toBe(true);

  // Image build and registry readback are outside the local task boundary.
  // Submit their fixture receipts through the production preparation commit.
  const prepared = {
    ...candidate,
    runtime: { ...candidate.runtime, agent_installations: ['opencode' as const] },
  };
  const digest = `sha256:${artifact}`;
  const stopped = {
    schema_version: 1 as const,
    preparation_sha256: hash(options),
    exit_code: 0,
    kind: 'pod' as const,
  };
  const unit = 'malm-preparation-' + hash(preparation).slice(0, 32);
  await commitControllerPreparation(controller, preparation, {
    image: {
      protocol: 'controller_prepared_image_v1',
      artifact_sha256: artifact,
      preparation: {
        candidate: prepared,
        stopped,
        image_export: {
          protocol: 'preparation_image_export_v1',
          owner: options.owner,
          candidate_sha256: hash(prepared),
          archive: join(options.directory, '.oci-exports/image.tar'),
          archive_sha256: artifact,
          archive_bytes: 1024,
          digest,
          image_id: prepared.runtime.image_id,
          platform: prepared.runtime.platform,
        },
      },
      registry: {
        protocol: 'prepared_registry_image_v1',
        image: `registry.invalid/malm/prepared/${preparation.org_id}/${preparation.evaluation_id}@${digest}`,
        digest,
        config_digest: digest,
        platform: prepared.runtime.platform,
        image_id: prepared.runtime.image_id,
        archive_sha256: artifact,
        verified_bytes: 1024,
        verified_files: 2,
      },
    },
    stopped: {
      protocol: 'controller_preparation_stop_v1',
      scope: preparation,
      host: {
        kind: 'pod' as const,
        protocol: 'controller_preparation_pod_v1' as const,
        unit,
        namespace: 'malm-preparation',
        name: controllerPreparationPodName(unit),
        uid: 'pod-uid',
        pod_absent: true as const,
        observed_at: now(),
      },
      preparation: stopped,
    },
    expected: {
      preparation_pod_namespace: 'malm-preparation',
      preparation_pod_mode: true,
      preparation_exit_code: 0,
    },
  });
};
