import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  kubernetesPodPlanSchema,
  kubernetesReviewerResources,
  runtimeImagesSchema,
  runtimeRegistryReference,
  trialLaunchIntentSchema,
} from '@malm/eval-contracts';
import type { EvalAgent, KubernetesEnvironment } from '@malm/eval-contracts';
import { ControllerOperationError } from '../diagnostics.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { computeNamespace, rehearsalModelFixture } from '../config.schema.ts';
import { controllerKubernetesKubeconfig, kubernetesControl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { controllerReviewerPlanSchema } from '../saved/saved.schema.ts';
import type { ReviewerAllocation, ReviewerCall } from './owner.ts';

type ReviewerPlanRequest = {
  directory: string;
  network: Pick<KubernetesEnvironment, 'model_gateway' | 'model_ca' | 'plan_auth'>;
  agent: EvalAgent['kind'];
};

/** The one registry reviewer image the sealed release ships for this coding agent. */
const catalogReviewerImage = async (
  config: ExecutionControllerConfig,
  agent: EvalAgent['kind'],
) => {
  if (!config.CONTROLLER_REGISTRY_ENDPOINT) {
    return undefined;
  }
  const catalog = runtimeImagesSchema.parse(
    parseJson(
      await readFile(
        join(
          config.CONTROLLER_RUNTIME_DIRECTORY,
          'dist/eval-runtime/preparation/runtime/runtime-images.json',
        ),
        'utf8',
      ),
    ),
  );
  const [reviewer, ...other] = catalog.images.filter(
    (entry) => entry.kind === 'judge' && entry.installations[0]?.startsWith(agent + '@'),
  );
  if (!reviewer || other.length) {
    return undefined;
  }
  const registry = new URL(config.CONTROLLER_REGISTRY_ENDPOINT).host;
  return runtimeRegistryReference(registry, reviewer.image_id);
};

const reviewerImage = async (config: ExecutionControllerConfig, agent: EvalAgent['kind']) => {
  const image =
    (config.CONTROLLER_REHEARSAL === '1' ? config.CONTROLLER_REVIEWER_IMAGE : undefined) ||
    (await catalogReviewerImage(config, agent));
  if (!image) {
    throw new ControllerOperationError(
      'CONTROLLER_REVIEWER_IMAGE_MISSING',
      `The sealed release must provide one registry reviewer image for ${agent}.`,
    );
  }
  return image;
};

const freezeReviewerPlan = async (
  { config, scope }: ReviewerCall,
  trial: ReviewerAllocation,
  { directory, network, agent }: ReviewerPlanRequest,
) => {
  const image = await reviewerImage(config, agent);
  const operation = {
    protocol: 'controller_kubernetes_v1' as const,
    operation: 'place' as const,
    directory: join(directory, 'control'),
    context_id: trial.context_id,
    scope: {
      org_id: scope.org_id,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      controller_id: scope.controller_id,
      controller_epoch: scope.action_revision,
      trial_id: trial.trial_id,
      attempt: trial.attempt,
    },
    intent_id: randomUUID(),
    environment: {
      kubeconfig: controllerKubernetesKubeconfig(config),
      namespace: computeNamespace(config),
      purpose: 'reviewer' as const,
      controller_managed: true,
      image,
      disk_mib: 1024,
      resources: kubernetesReviewerResources,
      allow_fixture: rehearsalModelFixture(config),
      apparmor: config.CONTROLLER_TRIAL_APPARMOR,
      ...network,
    },
  };
  const pod = kubernetesPodPlanSchema.parse(
    await kubernetesControl(config, { ...operation, operation: 'plan' }),
  );
  return {
    operation,
    intent: trialLaunchIntentSchema.parse({
      protocol: 'kubernetes_attempt_v1',
      intent_id: operation.intent_id,
      pod_name: 'trial-' + trial.context_id.replaceAll('-', ''),
      namespace: operation.environment.namespace,
      image: operation.environment.image,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
      pod_spec_sha256: canonicalJson(toJsonValue(pod)).hash,
      created_at: new Date().toISOString(),
    }),
  };
};

/** Freeze the original plan before any placement; recovery never manufactures another pod. */
export const planControllerReviewer = async (
  call: ReviewerCall,
  trial: ReviewerAllocation,
  request: ReviewerPlanRequest,
) => {
  if (trial.reviewer) {
    return trial.reviewer;
  }
  if (trial.state !== 'queued') {
    throw new Error('Saved judging requires its pinned reviewer image and original allocation.');
  }
  const path = join(request.directory, 'reviewer-plan.json');
  let planned = await optionalControllerFact(path, controllerReviewerPlanSchema);
  if (!planned) {
    planned = await freezeReviewerPlan(call, trial, request);
    await saveControllerFact(path, planned);
  }
  return call.owner.pin(call.scope, trial.trial_id, {
    protocol: 'controller_saved_reviewer_v1',
    ...planned,
    identity: null,
    placement_requested: false,
    launch_requested: false,
    stop_proof: null,
    release_proof: null,
  });
};
