import { execFile } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerChildEnvironment, controllerKubernetesKubeconfig } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import { ChildPodError } from '../runtime/child-access.ts';
import {
  childDiscardedSchema,
  childExportedSchema,
  childInvokedSchema,
  childPlacedSchema,
  childStagedSchema,
} from './kubernetes-child.schema.ts';

/** One offline or inspector child as Malm's Kubernetes environment builds it; journaled in its intent. */
export type ChildEnvironmentPod = {
  namespace: string;
  name: string;
  intent_id: string;
  image: string;
  profile: 'offline' | 'inspector';
  directory: string;
  address?: string | undefined;
};

type Target = { pod: ChildEnvironmentPod; journal: string };
type Limits = { maxBuffer: number; timeout?: number; signal?: AbortSignal };

/** The environment raises `CHILD_<CODE>: <fixed message>`; other helper output is never surfaced. */
const helperFailure = /^RuntimeError: (CHILD_[A-Z_]+): (.{1,512})$/mu;
const placementHint =
  'inspect the child node pool, its taint and the pod events, then retry; the unverified pod is deleted by UID.';

/** The helper's own code and message, journaled with its stderr for the operator. */
const helperError = async (
  journal: string,
  failure: { error: ExecFileException; stderr: string },
) => {
  const [, code = 'CHILD_POD_COORDINATION_FAILED', message] =
    helperFailure.exec(failure.stderr) ?? [];
  const error = new ChildPodError(
    code,
    message ?? 'Kubernetes child coordination failed.',
    journal,
    code === 'CHILD_POD_UNSCHEDULABLE' || code === 'CHILD_POD_PLACEMENT_UNCONFIRMED'
      ? placementHint
      : undefined,
    { cause: failure.error },
  );
  await saveControllerFact(join(journal, 'helper-' + randomUUID() + '.json'), {
    code,
    signal: failure.error.signal ?? null,
    stderr: failure.stderr.slice(-65536),
  }).catch(() => undefined);
  return error;
};

const parseReply = (journal: string, stdout: string) => {
  try {
    return parseJson(stdout);
  } catch (cause) {
    throw new ChildPodError(
      'CHILD_POD_COORDINATION_FAILED',
      'The child helper reply is not JSON.',
      journal,
      undefined,
      { cause },
    );
  }
};

/**
 * Run one `controller_child_v1` operation through the sealed helper. The invoke reply holds up
 * to 16 MiB of child output, JSON-escaped, so each call sets its own buffer and deadline.
 */
const runChildHelper = (
  config: ExecutionControllerConfig,
  target: Target & { request: object },
  limits: Limits,
) =>
  new Promise<unknown>((resolve, reject) => {
    const settle = (error: ExecFileException | null, stdout: string, stderr: string) => {
      if (!error) {
        try {
          resolve(parseReply(target.journal, stdout));
        } catch (failure) {
          reject(failure instanceof Error ? failure : new Error('Invalid child helper reply.'));
        }
      } else if (limits.signal?.aborted) {
        reject(new Error('The child helper stopped on abort.', { cause: limits.signal.reason }));
      } else {
        void helperError(target.journal, { error, stderr }).then(reject);
      }
    };
    const process = execFile(
      config.CONTROLLER_PYTHON,
      [
        join(
          config.CONTROLLER_RUNTIME_DIRECTORY,
          'dist/eval-runtime/execution/kubernetes/kubernetes-control.py',
        ),
      ],
      {
        env: { ...controllerChildEnvironment(config), PYTHONDONTWRITEBYTECODE: '1' },
        killSignal: 'SIGKILL',
        ...limits,
      },
      settle,
    );
    process.stdin?.on('error', reject);
    process.stdin?.end(
      JSON.stringify({
        protocol: 'controller_child_v1',
        kubeconfig: controllerKubernetesKubeconfig(config),
        pod: target.pod,
        ...target.request,
      }),
    );
  });

const replyLimit = 1024 ** 2;

/** Offline and inspector child pods through Malm's Kubernetes Harbor environment. */
export const kubernetesChild = {
  /** Create and read back the policy, then the pod; resolves once the pod is ready on a node. */
  place: async (config: ExecutionControllerConfig, target: Target, signal: AbortSignal) =>
    childPlacedSchema.parse(
      await runChildHelper(
        config,
        { ...target, request: { operation: 'place' } },
        // Up to 60 s of creates and read-back, then a 120 s readiness wait whose polls can
        // overrun; the margin lets the environment report CHILD_POD_UNSCHEDULABLE itself.
        { maxBuffer: replyLimit, timeout: 300000, signal },
      ),
    ),
  /** Delete this intent's pod and policy by UID; a foreign UID at the name is reported only. */
  discard: async (config: ExecutionControllerConfig, target: Target) =>
    childDiscardedSchema.parse(
      await runChildHelper(
        config,
        { ...target, request: { operation: 'discard' } },
        { maxBuffer: replyLimit, timeout: 180000 },
      ),
    ),
  stage: async (
    config: ExecutionControllerConfig,
    target: Target & { uid: string },
    signal: AbortSignal,
  ) =>
    childStagedSchema.parse(
      await runChildHelper(
        config,
        { ...target, request: { operation: 'stage', uid: target.uid } },
        { maxBuffer: replyLimit, signal },
      ),
    ),
  /** Run the sealed entry once; an abort kills the helper and the caller stops the pod by UID. */
  invoke: async (
    config: ExecutionControllerConfig,
    target: Target & { uid: string; entry: string; invocation: string },
    signal: AbortSignal,
  ) =>
    childInvokedSchema.parse(
      await runChildHelper(
        config,
        {
          ...target,
          request: {
            operation: 'invoke',
            uid: target.uid,
            entry: target.entry,
            invocation: target.invocation,
          },
        },
        { maxBuffer: 128 * 1024 ** 2, signal },
      ),
    ),
  /** Stream one declared output into the unit directory once its bytes and any declared SHA-256 match. */
  export: async (
    config: ExecutionControllerConfig,
    target: Target & {
      uid: string;
      output: {
        path: string;
        max_bytes: number;
        optional: boolean;
        bytes: number | null;
        sha256: string | null;
      };
    },
    timeout: number,
  ) =>
    childExportedSchema.parse(
      await runChildHelper(
        config,
        { ...target, request: { operation: 'export', uid: target.uid, output: target.output } },
        { maxBuffer: replyLimit, timeout },
      ),
    ),
};
