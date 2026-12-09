import { expect } from 'vitest';
import { v4 as randomUUID } from 'uuid';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerPreparationInvocationSchema,
  controllerPreparationRequest,
  controllerPreparationResources,
  controllerPreparationStopSchema,
  controllerPreparedImageSchema,
  preparationImageExportSchema,
  preparationOptionsFromRequest,
  preparedEvalCandidateSchema,
} from '@malm/eval-contracts';
import { config } from '../../apps/evals/src/execution/rerun.fixture.ts';
import {
  claimControllerPreparation,
  requestControllerPreparation,
} from '../../apps/api/src/evals/executions/controller/actions/preparation.ts';
import { controllerPreparationPodName } from '../../apps/api/src/evals/executions/controller/actions/preparation-pod.ts';
import { controller, evaluation, seed } from './controller-ownership.fixture.ts';

export const preparationCommitFixture = async () => {
  const trial = await seed(randomUUID(), 'kubernetes_v1');
  const scope = {
    org_id: trial.org_id,
    evaluation_id: evaluation,
    execution_id: trial.execution_id,
    request_id: trial.request_id,
    controller_id: trial.controller_id,
    action_revision: 1,
  };
  const artifact = 'a'.repeat(64);
  const claimed = await claimControllerPreparation(controller, scope, {
    artifact,
    resources: controllerPreparationResources,
  });
  expect.assert(claimed);
  const request = controllerPreparationRequest(
    scope,
    { ...config, evaluation_id: evaluation },
    'a'.repeat(64),
    controllerPreparationResources,
  );
  const invocation = controllerPreparationInvocationSchema.parse({
    operation: 'prepare',
    request,
  });
  const requestSha256 = canonicalJson(toJsonValue(invocation)).hash;
  expect(
    await requestControllerPreparation(controller, scope, { fingerprint: requestSha256 }),
  ).toBe(true);
  const options = preparationOptionsFromRequest(request);
  const preparationSha256 = canonicalJson(toJsonValue(options)).hash;
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'inventory',
    url: 'https://example.invalid/mcp',
    identity: { name: 'inventory' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: 'sha256:' + 'c'.repeat(64),
      platform: 'linux/arm64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
  });
  const digest = 'sha256:' + 'e'.repeat(64);
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: options.owner,
    candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
    archive: options.directory + '/.oci-exports/image.tar',
    archive_sha256: 'f'.repeat(64),
    archive_bytes: 1024,
    digest,
    image_id: candidate.runtime.image_id,
    platform: 'linux/arm64',
  });
  const registry = {
    protocol: 'prepared_registry_image_v1' as const,
    image: `registry.test/malm/prepared/${scope.org_id}/${scope.evaluation_id}@${digest}`,
    digest,
    config_digest: candidate.runtime.image_id,
    platform: 'linux/arm64' as const,
    image_id: candidate.runtime.image_id,
    archive_sha256: exported.archive_sha256,
    verified_bytes: 1024,
    verified_files: 2,
  };
  const stopped = {
    schema_version: 1 as const,
    preparation_sha256: preparationSha256,
    exit_code: 0,
    kind: 'pod' as const,
  };
  const saved = controllerPreparedImageSchema.parse({
    protocol: 'controller_prepared_image_v1',
    artifact_sha256: artifact,
    preparation: { candidate, image_export: exported, stopped },
    registry,
  });
  const unit = 'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const podHost = {
    kind: 'pod' as const,
    protocol: 'controller_preparation_pod_v1' as const,
    unit,
    namespace: 'malm-preparation',
    name: controllerPreparationPodName(unit),
    uid: 'pod-uid',
    pod_absent: true as const,
    observed_at: new Date().toISOString(),
  };
  const expected = {
    preparation_pod_namespace: 'malm-preparation',
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  };
  const podProof = () =>
    controllerPreparationStopSchema.parse({
      protocol: 'controller_preparation_stop_v1',
      scope,
      host: podHost,
      preparation: stopped,
    });
  return {
    scope,
    artifact,
    requestSha256,
    candidate,
    preparationSha256,
    registry,
    saved,
    stopped,
    unit,
    podHost,
    podProof,
    expected,
  };
};

export const committedCandidate = (fixture: {
  candidate: ReturnType<typeof preparedEvalCandidateSchema.parse>;
  registry: { image: string };
}) => ({
  ...fixture.candidate,
  runtime: { ...fixture.candidate.runtime, image: fixture.registry.image },
});

/** Starts the isolated PostgreSQL database and role pools the controller ownership suites share. */
