import { executionResourcesSchema } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { kubernetesChild } from '../sandbox/kubernetes-child.ts';
import {
  assertPreparationPodUid,
  prepareChildPod,
  preparePreparationPod,
  releaseChildPod,
  ChildPodError,
} from './child-pod.ts';
import type { ChildEntry, ChildPod, ChildPodProfile, PreparationPod } from './child-pod.ts';
import { stageChildInputs } from './child-staging.ts';
import type { BoundedChildInput } from './child-input.ts';

/** The pod route a bounded child resolved: its profile, reviewer and disk size. */
type RoutedChild = {
  podRoute: { entry: ChildEntry; profile: ChildPodProfile };
  reviewer: { name: string; node: string } | undefined;
  preparationPod: boolean;
  diskMiB: number;
};

const preparationResources = (invocation: object) => {
  const request = 'request' in invocation ? invocation.request : undefined;
  const resources =
    typeof request === 'object' && request !== null && 'resources' in request
      ? request.resources
      : undefined;
  return executionResourcesSchema.parse(resources);
};

export const prepareRoutedPod = async (
  config: ExecutionControllerConfig,
  child: {
    input: BoundedChildInput;
    route: RoutedChild;
    observation: { address: string } | null;
  },
  signal: AbortSignal,
): Promise<ChildPod | PreparationPod> => {
  const { input, route, observation } = child;
  if (route.preparationPod) {
    const { cpu_millis, memory_mib } = preparationResources(input.invocation);
    return await preparePreparationPod(
      config,
      {
        unit: input.unit,
        directory: input.directory,
        cpuMillis: cpu_millis,
        memoryMiB: memory_mib,
      },
      signal,
    );
  }
  return await prepareChildPod(
    config,
    {
      unit: input.unit,
      entry: route.podRoute.entry,
      profile: route.podRoute.profile,
      directory: input.directory,
      diskMiB: route.diskMiB,
      ...(observation ? { address: observation.address } : {}),
      ...(route.reviewer ? { reviewer: route.reviewer } : {}),
      ...(route.podRoute.profile === 'online' ? { egress: config.CONTROLLER_KUBE_API_EGRESS } : {}),
    },
    signal,
  );
};

/**
 * The pod never received its invocation: delete it by UID and retain nothing.
 * A replacement with another UID is never touched, including by cleanup.
 */
const releaseUninvokedPod = async (
  config: ExecutionControllerConfig,
  pod: ChildPod | PreparationPod,
  failure: { error: unknown; fallback: string },
): Promise<never> => {
  const { error } = failure;
  if (error instanceof ChildPodError && error.code === 'PREPARATION_POD_UID_CHANGED') {
    throw error;
  }
  await releaseChildPod(config, pod).catch((cleanup: unknown) => {
    throw new ChildPodError(
      'CHILD_POD_CLEANUP_UNCONFIRMED',
      (error instanceof Error ? error.message : failure.fallback) +
        ' Cleanup also failed: ' +
        (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
      pod.journal,
    );
  });
  throw error;
};

export const stageRoutedPod = async (
  config: ExecutionControllerConfig,
  pod: { childPod: ChildPod | PreparationPod; preparationPod: boolean },
  signal: AbortSignal,
) => {
  const { childPod } = pod;
  try {
    if (pod.preparationPod) {
      await assertPreparationPodUid(config, childPod);
    }
    if ('environment' in childPod && childPod.environment) {
      const { environment, journal, uid } = childPod;
      await kubernetesChild.stage(config, { pod: environment, journal, uid }, signal);
    } else {
      await stageChildInputs(config, childPod, signal);
    }
  } catch (error) {
    await releaseUninvokedPod(config, childPod, { error, fallback: 'Child staging failed.' });
  }
};

/**
 * Re-read the live UID immediately before the invocation exec. A transient
 * read failure still releases this pod by UID; a changed UID is never touched.
 */
export const recheckPreparationPod = async (
  config: ExecutionControllerConfig,
  childPod: PreparationPod | ChildPod,
) => {
  try {
    await assertPreparationPodUid(config, childPod);
  } catch (error) {
    await releaseUninvokedPod(config, childPod, {
      error,
      fallback: 'Preparation UID check failed.',
    });
  }
};
