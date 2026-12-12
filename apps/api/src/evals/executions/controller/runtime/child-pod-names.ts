import { join } from 'node:path';
import { controllerPreparationPodName } from '../actions/preparation-pod.ts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { ChildPodError } from './child-access.ts';
import type { ChildEnvironmentPod } from '../sandbox/kubernetes-child.ts';
import { preparationIdSchema, preparationPodUnitSchema } from './child.schema.ts';
import type { ChildIntent, ChildPidsLimit, ChildRuntimeIdentity } from './child.schema.ts';

export type ChildEntry =
  | 'controller-report.js'
  | 'controller-grade.js'
  | 'controller-judge.js'
  | 'controller-analysis-prepare.js'
  | 'controller-analysis.js'
  | 'linear-inspector.js'
  | 'controller-prepare.js';

/**
 * The inspector and the preparation coordinator keep their own 128-pid pool.
 * Offline kinds are deny-all; online kinds reach the API server and
 * hold one scoped reviewer grant. Preparation uses the static chart policies.
 */
export type ChildPodProfile = 'preparation' | 'offline' | 'inspector' | 'online';

export const childEntryProfile = (entry: ChildEntry, recovering = false): ChildPodProfile =>
  entry === 'linear-inspector.js'
    ? 'inspector'
    : entry === 'controller-prepare.js'
      ? 'preparation'
      : (entry === 'controller-judge.js' || entry === 'controller-analysis.js') && !recovering
        ? 'online'
        : 'offline';

export const childEntryPids = (entry: ChildEntry): ChildPidsLimit =>
  entry === 'linear-inspector.js' || entry === 'controller-prepare.js' ? 128 : 192;

export type ChildPodStop = ChildRuntimeIdentity & { journal: string };

export type ChildPod = ChildPodStop & {
  unit: string;
  entry: ChildEntry;
  intent_id: string;
  directory: string;
  /** Set when Malm's Kubernetes environment placed the pod: every later call goes through it. */
  environment?: ChildEnvironmentPod | undefined;
};

/** The environment's scope for a child it placed; an online child has none. */
export const childEnvironmentPod = (intent: ChildIntent): ChildEnvironmentPod | undefined =>
  intent.environment && {
    namespace: intent.namespace,
    name: intent.name,
    intent_id: intent.intent_id,
    image: intent.image,
    ...intent.environment,
  };

/**
 * The preparation coordinator has no per-pod policy or access grant: D1's static
 * chart objects are its boundary, and its UID-checked deletion is the stop proof.
 */
export type PreparationPod = {
  unit: string;
  entry: 'controller-prepare.js';
  namespace: string;
  name: string;
  uid: string;
  node_name: string;
  node_uid: string;
  pod_pids_limit: 128;
  intent_id: string;
  journal: string;
  directory: string;
};

export const preparationPodName = (unit: string) =>
  controllerPreparationPodName(preparationPodUnitSchema.parse(unit));

/**
 * The host of the controller's private registry. The coordinator forms runtime
 * image references from it; it is a host, never a credential.
 */
export const preparationPodRegistryHost = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_REGISTRY_ENDPOINT'>,
) => {
  const host = config.CONTROLLER_REGISTRY_ENDPOINT
    ? URL.parse(config.CONTROLLER_REGISTRY_ENDPOINT)?.host
    : undefined;
  if (!host) {
    throw new ChildPodError(
      'PREPARATION_POD_REGISTRY_UNCONFIGURED',
      'Pod-mode preparation requires CONTROLLER_REGISTRY_ENDPOINT for its runtime images.',
    );
  }
  return host;
};

export const preparationJournal = (config: ExecutionControllerConfig, unit: string) =>
  join(config.CONTROLLER_STATE_DIRECTORY, 'children', preparationPodUnitSchema.parse(unit));

/** The preparation's own id: the 32-hex scope hash its coordinator unit carries. */
export const preparationId = (unit: string) =>
  preparationIdSchema.parse(preparationPodUnitSchema.parse(unit).slice('malm-preparation-'.length));

export const preparationBuilderPodName = (id: string) => `builder-${id}`;

/**
 * The builder's own journal, nested inside the preparation's. It records the
 * builder pod exactly like a child does, so recovery can prove it by UID and
 * never adopt a foreign object.
 */
export const preparationBuilderJournal = (config: ExecutionControllerConfig, unit: string) =>
  join(preparationJournal(config, unit), 'builder');

/**
 * The chart renders the builder namespace only with `preparation.pods.enabled`.
 * Pod preparation refuses rather than target a namespace that was not rendered.
 */
export const preparationBuilderNamespace = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_BUILDER_NAMESPACE'>,
) => {
  const namespace = config.CONTROLLER_PREPARATION_BUILDER_NAMESPACE;
  if (!namespace) {
    throw new ChildPodError(
      'PREPARATION_POD_BUILDER_NAMESPACE_UNCONFIGURED',
      'Pod preparation requires the chart-rendered builder namespace (set preparation.pods.enabled and CONTROLLER_PREPARATION_BUILDER_NAMESPACE).',
    );
  }
  return namespace;
};

/** The builder ServiceAccount is static in the chart, so its name is configured, not derived. */
export const preparationBuilderServiceAccount = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_BUILDER'>,
) => config.CONTROLLER_PREPARATION_BUILDER;

/**
 * The mirrored `malm/buildkit` reference B2b-1's deploy records in the release's
 * `stage.json` and installs as the controller's environment.
 */
export const preparationBuilderImage = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_BUILDER_IMAGE'>,
) => {
  const image = config.CONTROLLER_PREPARATION_BUILDER_IMAGE;
  if (!image) {
    throw new ChildPodError(
      'PREPARATION_POD_BUILDER_IMAGE_MISSING',
      'Pod preparation requires the mirrored BuildKit image from the release stage (CONTROLLER_PREPARATION_BUILDER_IMAGE).',
    );
  }
  return image;
};

/**
 * The preparation namespace exists only when the chart rendered the preparation
 * objects (`preparation.pods.enabled`). Never target an unconfigured namespace.
 */
export const preparationPodNamespace = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_PREPARATION_NAMESPACE'>,
) => {
  const namespace = config.CONTROLLER_PREPARATION_NAMESPACE;
  if (!namespace) {
    throw new ChildPodError(
      'PREPARATION_POD_NAMESPACE_UNCONFIGURED',
      'Pod preparation requires the chart-rendered preparation namespace (set preparation.pods.enabled).',
    );
  }
  return namespace;
};

/** Every name and configured value the pods need, refused before any journal fact or pod. */
export const preparationPodTarget = <Request extends { unit: string }>(
  config: ExecutionControllerConfig,
  request: Request,
) => {
  const image = config.CONTROLLER_COMPUTE_IMAGE;
  if (!image) {
    throw new ChildPodError(
      'PREPARATION_POD_IMAGE_MISSING',
      'Pod preparation requires the sealed compute image.',
    );
  }
  const unit = preparationPodUnitSchema.parse(request.unit);
  const namespace = preparationPodNamespace(config);
  const serviceAccountName = config.CONTROLLER_PREPARATION_COORDINATOR;
  const name = preparationPodName(unit);
  // A runtime image reference cannot be formed without the registry host, so
  // refuse before any journal fact or pod exists.
  const registryHost = preparationPodRegistryHost(config);
  // Refuse an unconfigured builder before any journal fact or pod exists.
  preparationBuilderNamespace(config);
  preparationBuilderImage(config);
  const identification = preparationId(unit);
  const journal = preparationJournal(config, unit);
  return {
    request,
    image,
    unit,
    namespace,
    serviceAccountName,
    name,
    registryHost,
    identification,
    journal,
  };
};
