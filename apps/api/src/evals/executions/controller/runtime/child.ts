import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerChildEnvironment } from '../control.ts';
import { prepareComputeExec } from './compute.ts';
import { stopComputeRuntime } from './compute-lifecycle.ts';
import { prepareComputeCapture } from './compute-capture.ts';
import {
  preparationPodNamespace,
  releaseChildPod,
  stopChildPod,
  ChildPodError,
} from './child-pod.ts';
import type { ChildEntry, ChildPod, ChildPodProfile, PreparationPod } from './child-pod.ts';
import { ChildRetainError } from './child-staging.ts';
import { assertBoundedChildInput } from './child-input.ts';
import type { BoundedChildInput } from './child-input.ts';
import { exportPodChildOutputs, journalRetainedPod } from './child-outputs.ts';
import { attachChildFraming, spawnChildStream, waitForChildStream } from './child-stream.ts';
import type { ChildFraming } from './child-stream.ts';
import { childExecArgs } from './child-exec-args.ts';
import { prepareRoutedPod, recheckPreparationPod, stageRoutedPod } from './child-routed-pod.ts';
import { startEnvironmentChild } from './child-environment.ts';
import type { ChildResult } from './child-environment.ts';

declare const MALM_CONTROLLER_REGISTRY_HELPER: string | undefined;

const registryHelperPath = () =>
  fileURLToPath(
    new URL(
      typeof MALM_CONTROLLER_REGISTRY_HELPER === 'undefined'
        ? '../preparation/registry.py'
        : MALM_CONTROLLER_REGISTRY_HELPER,
      import.meta.url,
    ),
  );

/** Pod-mode registry operations run inside the controller container with its local credentials. */
export const runControllerRegistry = (
  config: ExecutionControllerConfig,
  invocation: object,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const process = execFile(
      config.CONTROLLER_PYTHON,
      [registryHelperPath()],
      {
        env: controllerChildEnvironment(config),
        maxBuffer: 1024 ** 2,
        timeout: 600000,
        killSignal: 'SIGKILL',
        signal,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error('Controller registry helper did not complete.', { cause: error }));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      },
    );
    process.stdin?.on('error', reject);
    process.stdin?.end(JSON.stringify(invocation));
  });
};

/**
 * Which kinds the pod runner hosts. Offline reporting, non-judging grading,
 * preparation, recovering judging/analysis and the inspector run as pods. Online
 * `kubernetes.js` and `trial-capture` keep their compute placement, and fresh
 * judging/analysis run as online pods with their own scoped reviewer grant.
 */
export type ChildPodRoute = { entry: ChildEntry; profile: ChildPodProfile };

/** Entries whose pod profile never depends on recovery. */
const fixedPodRoute = (entry: string): ChildPodRoute | undefined => {
  switch (entry) {
    case 'controller-report.js':
    case 'controller-grade.js':
    case 'controller-analysis-prepare.js':
      return { entry, profile: 'offline' };
    case 'linear-inspector.js':
      return { entry, profile: 'inspector' };
    case 'controller-prepare.js':
      return { entry, profile: 'preparation' };
    default:
      return undefined;
  }
};

export const controllerChildPodRoute = (input: {
  entry: string;
  recovering: boolean;
}): ChildPodRoute | undefined => {
  switch (input.entry) {
    case 'controller-judge.js':
    case 'controller-analysis.js':
      return {
        entry: input.entry,
        profile: input.recovering ? 'offline' : 'online',
      };
    default:
      return fixedPodRoute(input.entry);
  }
};

const assertPreparationOperation = (config: ExecutionControllerConfig, invocation: object) => {
  // The chart renders the preparation namespace only when preparation.pods is
  // enabled. Never target a namespace that was not rendered.
  preparationPodNamespace(config);
  const operation = 'operation' in invocation ? invocation.operation : undefined;
  if (operation !== 'prepare') {
    throw new ChildPodError(
      'PREPARATION_POD_OBSERVE_UNAVAILABLE',
      'Preparation recovery reads the coordinator pod journal; there is no observe entry.',
    );
  }
};

/**
 * A unit runs more than one sealed entry, so the pod route is per entry. The
 * reviewer pod and its placed node come from the controller's placement record,
 * never from the child or its invocation.
 */
const resolveChildRoute = (
  config: ExecutionControllerConfig,
  input: BoundedChildInput,
  recovering: boolean,
) => {
  const podRoute = controllerChildPodRoute({ entry: input.entry, recovering });
  const reviewer = podRoute?.profile === 'online' ? input.reviewer : undefined;
  const preparationPod = podRoute?.profile === 'preparation';
  const diskMiB = input.diskMiB ?? 0;
  if (podRoute && diskMiB < 1) {
    throw new Error('Pod child execution requires its bounded working-directory size.');
  }
  if (preparationPod) {
    assertPreparationOperation(config, input.invocation);
  }
  return { podRoute, reviewer, preparationPod, diskMiB };
};

const releaseChildPlacement = async (
  config: ExecutionControllerConfig,
  run: {
    childPod: ChildPod | PreparationPod | undefined;
    preparationPod: boolean;
    compute: { allocation: Parameters<typeof stopComputeRuntime>[1] } | undefined;
    ready: boolean;
    retain: boolean;
  },
) => {
  const { childPod } = run;
  if (childPod) {
    if (!run.ready || run.preparationPod) {
      // The pod never received its invocation, or its UID-checked deletion is the
      // preparation stop proof: delete it by UID and retain nothing.
      await releaseChildPod(config, childPod);
    } else if (!run.retain && 'policy_uid' in childPod) {
      await stopChildPod(config, childPod);
    }
  } else if (run.compute) {
    await stopComputeRuntime(config, run.compute.allocation);
  }
};

const prepareRemoteChild = async (
  config: ExecutionControllerConfig,
  input: BoundedChildInput,
  signal: AbortSignal,
) => {
  const compute = input.compute
    ? await prepareComputeExec(config, { ...input.compute, invocation: input.invocation }, signal)
    : undefined;
  const capture = input.computeCapture
    ? await prepareComputeCapture(
        config,
        { allocation: input.computeCapture, input: input.invocation },
        signal,
      )
    : undefined;
  return { compute, capture, remote: compute ?? capture };
};

type RemoteChild = Awaited<ReturnType<typeof prepareRemoteChild>>;

const childFraming = (
  config: ExecutionControllerConfig,
  child: {
    input: BoundedChildInput;
    childPod: ChildPod | PreparationPod | undefined;
    capture: RemoteChild['capture'];
    remote: RemoteChild['remote'];
    signal: AbortSignal;
  },
): ChildFraming => {
  const { input, childPod, remote } = child;
  return {
    pod: childPod !== undefined,
    singleShot: Boolean(child.capture || childPod),
    greeting: childPod
      ? 'ready ' + childPod.uid + ' ' + config.CONTROLLER_RUNTIME_SHA256
      : remote?.greeting,
    invocation: childPod ? input.invocation : remote?.invocation,
    dispatch: input.dispatch,
    observe: input.observe,
    signal: child.signal,
  };
};

const awaitChildResult = async (
  config: ExecutionControllerConfig,
  run: {
    input: BoundedChildInput;
    /** Whether the invocation may have reached the child, so its stop must be proven. */
    ready: () => boolean;
    result: Promise<ChildResult>;
    childPod: ChildPod | PreparationPod | undefined;
    preparationPod: boolean;
    compute: { allocation: Parameters<typeof stopComputeRuntime>[1] } | undefined;
    diskMiB: number;
  },
  detach: () => void,
) => {
  const { childPod } = run;
  let retain = false;
  try {
    const result = await run.result;
    if (childPod && result.code === 0 && !run.preparationPod) {
      await exportPodChildOutputs(config, childPod, {
        input: run.input,
        stdout: result.stdout,
        diskMiB: run.diskMiB,
      });
    }
    return result;
  } catch (error) {
    if (error instanceof ChildRetainError) {
      retain = true;
      if (childPod) {
        await journalRetainedPod(childPod, error);
      }
    }
    throw error;
  } finally {
    detach();
    await releaseChildPlacement(config, { ...run, ready: run.ready(), retain });
  }
};

/** A pod Malm's Kubernetes environment placed; every later call goes through it. */
const environmentChild = (childPod: ChildPod | PreparationPod | undefined) =>
  childPod && 'environment' in childPod && childPod.environment
    ? { ...childPod, environment: childPod.environment }
    : undefined;

/** Task/capture children stay unprivileged; only the sealed preparation coordinator uses root. */
export const runBoundedChild = async (
  config: ExecutionControllerConfig,
  input: BoundedChildInput,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  const { recovering, observation } = assertBoundedChildInput(input);
  const { compute, capture, remote } = await prepareRemoteChild(config, input, signal);
  const route = resolveChildRoute(config, input, recovering);
  const { podRoute, preparationPod } = route;
  signal.throwIfAborted();
  const childPod = podRoute
    ? await prepareRoutedPod(config, { input, route: { ...route, podRoute }, observation }, signal)
    : undefined;
  if (childPod && input.entry !== 'linear-inspector.js') {
    await stageRoutedPod(config, { childPod, preparationPod }, signal);
  }
  if (preparationPod && childPod) {
    await recheckPreparationPod(config, childPod);
  }
  const placement = { input, childPod, preparationPod, compute, diskMiB: route.diskMiB };
  const environmentPod = environmentChild(childPod);
  if (environmentPod) {
    const run = startEnvironmentChild(config, { input, childPod: environmentPod }, signal);
    return awaitChildResult(config, { ...placement, ...run }, () => {});
  }
  const args = childExecArgs(config, input.entry, { childPod, preparationPod, remote });
  // A preparation coordinator receives its invocation immediately and writes one
  // plain result line; every other pod child proves its identity with a greeting.
  const stream = spawnChildStream(config, args, { ready: preparationPod, signal });
  attachChildFraming(stream, childFraming(config, { input, childPod, capture, remote, signal }));
  if (preparationPod) {
    stream.child.stdin.end(JSON.stringify(input.invocation) + '\n');
  }
  return awaitChildResult(
    config,
    {
      ...placement,
      ready: () => stream.ready,
      result: waitForChildStream(stream).then((code) => ({
        code,
        stdout: stream.stdout,
        stderr: stream.stderr,
      })),
    },
    () => {
      signal.removeEventListener('abort', stream.stop);
    },
  );
};
