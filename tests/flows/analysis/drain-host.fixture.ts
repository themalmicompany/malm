import { vi, type Mock } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import type { KubernetesControlRequest } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../../../apps/api/src/evals/executions/controller/config.schema.ts';

/** What the drain suites' fakes record: controller facts, file ownership and call order. */
export const state = {
  facts: new Map<string, string>(),
  owners: new Map<string, number>(),
  modes: new Map<string, number>(),
  childCalls: 0,
  order: new Array<string>(),
};

export const host: {
  runBoundedChild: Mock<
    (
      config: ExecutionControllerConfig,
      input: { entry: string; invocation: unknown },
      signal: AbortSignal,
    ) => Promise<{ code: number | null; stdout: string; stderr: string }>
  >;
  confirmChildStopped: Mock<(...args: unknown[]) => Promise<unknown>>;
  kubernetesControl: Mock<
    (config: ExecutionControllerConfig, request: KubernetesControlRequest) => Promise<unknown>
  >;
  /** kubectl as `controllerKubectl` runs it: a promise with the child's stdin. */
  kubectl: Mock<
    (
      config: ExecutionControllerConfig,
      args: string[],
    ) => Promise<{ stdout: string; stderr: string }> & {
      child: { stdin: { end: (input: string) => void } };
    }
  >;
} = {
  runBoundedChild: vi.fn(),
  confirmChildStopped: vi.fn(),
  kubernetesControl: vi.fn(),
  kubectl: vi.fn(),
};

const placedPod = (request: KubernetesControlRequest) =>
  Promise.resolve({
    state: 'ready',
    identity: {
      namespace: request.environment.namespace,
      name: 'trial-' + request.context_id.replaceAll('-', ''),
      uid: randomUUID(),
      disk_uid: randomUUID(),
      volume_uid: randomUUID(),
      node_name: 'fixture-node',
      node_uid: randomUUID(),
    },
    phase: 'Running',
    image_ids: [request.environment.image],
  });

/** One healthy cluster reply per reviewer operation. */
const kubernetesReplies: Record<
  KubernetesControlRequest['operation'],
  (request: KubernetesControlRequest) => Promise<unknown>
> = {
  plan: () => Promise.resolve({ pod: {}, disk_mib: 1024, egress: [], allow_fixture: true }),
  place: placedPod,
  observe: placedPod,
  stop: (request) =>
    Promise.resolve({
      identity: request.identity,
      node_runtime_absent: true,
      observed_at: new Date().toISOString(),
    }),
  release: (request) =>
    Promise.resolve({
      identity: request.identity,
      acknowledgement_sha256: request.acknowledgement_sha256,
      workspace_absent: true,
      observed_at: new Date().toISOString(),
    }),
  'capture-reviewer': async (request) => {
    const captureDirectory = join(request.directory, 'reviewer-capture');
    await mkdir(captureDirectory, { recursive: true });
    return {
      protocol: 'controller_reviewer_capture_v1',
      identity: request.identity,
      directory: captureDirectory,
      files: [],
      reader_stopped: true,
    };
  },
  'confirm-absent': () => Promise.resolve({ state: 'absent', workspace_absent: true }),
  'discard-unstarted': () => Promise.resolve({ workspace_absent: true }),
};

export const resetDrainHost = () => {
  state.facts.clear();
  state.owners.clear();
  state.modes.clear();
  state.childCalls = 0;
  state.order.length = 0;
  host.runBoundedChild.mockReset();
  host.confirmChildStopped.mockReset().mockResolvedValue({
    kind: 'pod',
    protocol: 'controller_child_pod_v1',
    unit: 'malm-analysis-fixture',
    pods: [],
    node_runtime_absent: true,
    workspace_absent: true,
    observed_at: new Date().toISOString(),
  });
  host.kubernetesControl
    .mockReset()
    .mockImplementation((_config, request) => kubernetesReplies[request.operation](request));
};

export const operationCount = (operation: KubernetesControlRequest['operation']) =>
  host.kubernetesControl.mock.calls.filter(([, request]) => request.operation === operation).length;
