import { canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import { controllerPreparationRequest, preparationOptionsFromRequest } from '@malm/eval-contracts';
import type {
  controllerActionClaimSchema,
  controllerExecutionActionSchema,
  controllerPreparationClosureSchema,
  controllerPreparationStopSchema,
  controllerPreparedImageSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { controllerPreparationPodName } from './preparation-pod.ts';

type Scope = z.infer<typeof controllerActionClaimSchema>;
type Action = z.infer<typeof controllerExecutionActionSchema>;
type WorkRow = z.infer<typeof controllerActionWorkRowSchema>;
type Closure = z.infer<typeof controllerPreparationClosureSchema>;
type Stop = z.infer<typeof controllerPreparationStopSchema>;
type PreparedImage = z.infer<typeof controllerPreparedImageSchema>;
type Options = ReturnType<typeof preparationOptionsFromRequest>;

export type PreparationExpectation = {
  preparation_pod_namespace?: string;
  preparation_pod_mode?: boolean;
  preparation_exit_code?: number | null;
};

/** The preparation options frozen by the claimed action. */
export const frozenPreparationOptions = (scope: Scope, row: WorkRow, action: Action) =>
  preparationOptionsFromRequest(
    controllerPreparationRequest(scope, row.config, row.input_manifest.sha256, action.resources),
  );

const preparationUnit = (scope: Scope) =>
  'malm-preparation-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);

const staleObservation = (observedAt: string) =>
  Math.abs(Date.now() - Date.parse(observedAt)) > 60000;

const closureHostMatches = (
  proof: Closure,
  unit: string,
  expected: PreparationExpectation | undefined,
) =>
  'kind' in proof.host
    ? proof.host.name === controllerPreparationPodName(unit) &&
      Boolean(expected?.preparation_pod_namespace) &&
      proof.host.namespace === expected?.preparation_pod_namespace
    : proof.host.group === `/system.slice/${unit}.service`;

const beforeLaunchDiffers = (
  proof: Extract<Closure, { protocol: 'controller_preparation_before_launch_v1' }>,
  action: Action,
) =>
  action.state !== 'unknown' ||
  proof.preparation.stopped.unit !==
    `malmprep${action.scope.execution_id.replaceAll('-', '')}e${String(action.scope.action_revision)}.slice` ||
  proof.artifact_sha256 !== action.artifact_sha256 ||
  proof.request_sha256 !== action.request_sha256;

/** True when a stop proof does not confirm the original preparation processes stopped. */
export const closureProofDiffers = (
  proof: Closure,
  action: Action,
  frozen: { options: Options; expected?: PreparationExpectation | undefined },
) => {
  const unit = preparationUnit(action.scope);
  return (
    !sameJson(proof.scope, action.scope) ||
    proof.host.unit !== unit ||
    !closureHostMatches(proof, unit, frozen.expected) ||
    staleObservation(proof.host.observed_at) ||
    (proof.protocol !== 'controller_preparation_no_start_v1' &&
      proof.preparation.preparation_sha256 !== canonicalJson(toJsonValue(frozen.options)).hash) ||
    (proof.protocol === 'controller_preparation_before_launch_v1' &&
      beforeLaunchDiffers(proof, action))
  );
};

export type PodPreparation = {
  scope: Scope;
  action: Action;
  saved: PreparedImage;
  proof: Stop;
  options: Options;
};

const podHostMatches = (proof: Stop, unit: string, expected: PreparationExpectation) =>
  'kind' in proof.host &&
  proof.host.replacement_uid === undefined &&
  proof.host.unit === unit &&
  proof.host.name === controllerPreparationPodName(unit) &&
  Boolean(expected.preparation_pod_namespace) &&
  proof.host.namespace === expected.preparation_pod_namespace;

// The controller's exit observation and UID-checked stop proof are the facts the pod did not author.
const podStopDiffers = (
  { scope, saved, proof }: PodPreparation,
  expected: PreparationExpectation,
) => {
  const podStopped = saved.preparation.stopped;
  return (
    !sameJson(proof.scope, scope) ||
    !podHostMatches(proof, preparationUnit(scope), expected) ||
    staleObservation(proof.host.observed_at) ||
    !sameJson(proof.preparation, podStopped) ||
    podStopped.exit_code !== 0 ||
    podStopped.exit_code !== expected.preparation_exit_code
  );
};

const imageExportDiffers = ({ saved, options }: PodPreparation) => {
  const output = saved.preparation;
  const exported = output.image_export;
  return (
    !sameJson(exported.owner, options.owner) ||
    output.stopped.preparation_sha256 !== canonicalJson(toJsonValue(options)).hash ||
    exported.candidate_sha256 !== canonicalJson(toJsonValue(output.candidate)).hash ||
    output.candidate.runtime.image_id !== exported.image_id ||
    output.candidate.runtime.platform !== exported.platform
  );
};

const registryDiffers = ({ scope, saved }: PodPreparation) => {
  const { registry } = saved;
  const exported = saved.preparation.image_export;
  return (
    registry.digest !== exported.digest ||
    registry.image_id !== exported.image_id ||
    registry.archive_sha256 !== exported.archive_sha256 ||
    registry.platform !== exported.platform ||
    !registry.image.endsWith(`@${registry.digest}`) ||
    !registry.image.includes(`/malm/prepared/${scope.org_id}/${scope.evaluation_id}@`) ||
    registry.verified_bytes > exported.archive_bytes + 5 * 1024 ** 2
  );
};

/**
 * True when a pod receipt is not the exact tagged receipt sealed by the pod for this frozen
 * action, or its registry image is not the exported one.
 */
export const podPreparationDiffers = (
  preparation: PodPreparation,
  expected: PreparationExpectation,
) =>
  preparation.action.phase !== 'preparation' ||
  !['requested', 'unknown'].includes(preparation.action.state) ||
  preparation.saved.artifact_sha256 !== preparation.action.artifact_sha256 ||
  podStopDiffers(preparation, expected) ||
  imageExportDiffers(preparation) ||
  registryDiffers(preparation);
