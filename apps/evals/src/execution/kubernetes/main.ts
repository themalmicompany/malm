import type { ControllerAgentActivity } from '@malm/eval-contracts';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  controllerComputeTokenPath,
  controllerComputeWorkspace,
  controllerRuntimeGroupResultSchema,
  controllerRuntimeInvocationSchema,
} from '@malm/eval-contracts';
import { readTrialRecords } from '../../storage/trial-storage.ts';
import { atomicFile, durableDirectory } from '../../storage/io/atomic-file.ts';
import { executeAssignedEvaluation } from '../assigned/execute.ts';
import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { processIdentity } from '../../runtime/linux-process.ts';
import { connectController, controllerChannel } from './controller-channel.ts';
import { boundedRuntimeScope, computeGreeting } from './bounded-scope.ts';

const readLegacyInvocation = async () => {
  return readBoundedStdin(1024 * 1024, 'Kubernetes assignment exceeds its input allowance.');
};

const readStdio = () => {
  const input = process.stdin;
  let bytes = 0;
  input.on('data', (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes > 1024 ** 2 + 65536) {
      input.destroy(new Error('Controller runtime input exceeded its allowance.'));
    }
  });
  const lines = createInterface({ input, crlfDelay: Infinity });
  return {
    replies: lines[Symbol.asyncIterator](),
    output: process.stdout,
    close: () => {
      lines.close();
      input.destroy();
    },
    requestPrefix: 'request ',
  };
};

const nextReply = async (
  replies: ReturnType<typeof readStdio>['replies'],
): Promise<string | undefined> => {
  const result = await replies.next();
  return result.done ? undefined : result.value;
};

type RuntimeInvocation = ReturnType<typeof controllerRuntimeInvocationSchema.parse>;
type ControllerStdio = ReturnType<typeof readStdio>;
type ControllerChannel = ReturnType<typeof controllerChannel>;
type ComputeScope = Awaited<ReturnType<typeof computeGreeting>>;

const readInvocation = async (stdio: ControllerStdio | undefined) => {
  const firstLine = stdio ? await nextReply(stdio.replies) : await readLegacyInvocation();
  if (typeof firstLine !== 'string' || Buffer.byteLength(firstLine) > 1024 ** 2) {
    throw new Error('Kubernetes assignment exceeds its input allowance.');
  }
  return controllerRuntimeInvocationSchema.parse(parseJson(firstLine));
};

const assertComputeInvocation = (
  invocation: RuntimeInvocation,
  compute: boolean,
  computeScope: ComputeScope | undefined,
) => {
  if (compute !== Boolean(invocation.compute)) {
    throw new Error('Compute placement must use the pod-bound controller stream.');
  }
  if (invocation.compute?.artifact_sha256 !== computeScope?.release) {
    throw new Error('Compute invocation requires its original sealed release.');
  }
};

const main = async () => {
  const compute = process.argv[2] === '--compute-stdio';
  const stdio = compute || process.argv[2] === '--controller-stdio' ? readStdio() : undefined;
  try {
    const computeScope = compute ? await computeGreeting(import.meta.url) : undefined;
    const invocation = await readInvocation(stdio);
    assertComputeInvocation(invocation, compute, computeScope);
    await run(invocation, stdio, computeScope);
  } finally {
    stdio?.close();
  }
};

const scopesMatchAssignment = (
  input: RuntimeInvocation,
  scopes: NonNullable<RuntimeInvocation['runtime_group']>,
) => {
  const { assignment } = input;
  const primary = canonicalJson(toJsonValue(input.scope)).hash;
  return (
    scopes.some((scope) => canonicalJson(toJsonValue(scope)).hash === primary) &&
    scopes.length === assignment.attempts.length &&
    scopes.every(
      (scope) =>
        scope.execution_id === assignment.execution_id &&
        assignment.attempts.some(
          (trial) => trial.trial_id === scope.trial_id && trial.attempt === scope.attempt,
        ),
    )
  );
};

const assertAssignedScopes = (input: RuntimeInvocation, stdio: ControllerStdio | undefined) => {
  if (Boolean(stdio) === Boolean(input.socket_path)) {
    throw new Error('Kubernetes runtime invocation differs from its controller transport.');
  }
  const assignment = input.assignment;
  if (!assignment.kubernetes.controller_managed) {
    throw new Error('Managed Kubernetes work requires its controller process contract.');
  }
  const scopes = input.runtime_group ?? [input.scope];
  if (!scopesMatchAssignment(input, scopes)) {
    throw new Error('Controller scopes differ from the assigned trials.');
  }
  if (!assignment.task_enforcement || !isAbsolute(assignment.directory)) {
    throw new Error('Kubernetes execution requires a bounded controller assignment.');
  }
  return { scopes, enforcement: assignment.task_enforcement };
};

const computePodMatches = ({ compute, assignment }: RuntimeInvocation) =>
  process.getuid?.() === 2000 &&
  process.env['MALM_RUNTIME_POD_UID'] === compute?.pod_uid &&
  process.env['MALM_RUNTIME_NODE_NAME'] === compute?.node_name &&
  process.env['MALM_RUNTIME_NAMESPACE'] === assignment.kubernetes.namespace;

const computeWorkspaceMatches = ({ assignment }: RuntimeInvocation) =>
  assignment.kubernetes.kubeconfig === controllerComputeTokenPath &&
  assignment.directory === join(controllerComputeWorkspace, 'run');

const assertComputeRuntime = (input: RuntimeInvocation, stdio: ControllerStdio | undefined) => {
  if (input.compute && (!stdio || !computePodMatches(input) || !computeWorkspaceMatches(input))) {
    throw new Error('Compute runtime differs from its recorded pod, workspace or sealed release.');
  }
};

/** Publish the exclusive fence on disk before any task can start. */
const publishLaunchFence = async (input: RuntimeInvocation) => {
  const { assignment, compute } = input;
  const parent = dirname(assignment.directory);
  await durableDirectory(parent);
  const fingerprint = canonicalJson(
    toJsonValue({
      ...input,
      assignment: { ...assignment, environment: {} },
    }),
  ).hash;
  await atomicFile(
    join(parent, `${basename(assignment.directory)}.launch.json`),
    JSON.stringify({
      protocol: input.protocol,
      execution_id: assignment.execution_id,
      fingerprint,
      ...(compute ? { compute } : {}),
      process: await processIdentity(),
      created_at: new Date().toISOString(),
    }),
  );
};

const reportOutcome = async (
  input: RuntimeInvocation,
  outcome: Record<string, unknown>,
  resultPrefix: string,
) => {
  if ((input.runtime_group ?? [input.scope]).length > 1) {
    const attempts = (await readTrialRecords(input.assignment.directory)).flatMap((trial) => {
      const { status, trial_id, attempt } = trial;
      return status === 'completed' || status === 'failed' || status === 'cancelled'
        ? [{ status, trial_id, attempt }]
        : [];
    });
    console.log(
      resultPrefix +
        JSON.stringify(controllerRuntimeGroupResultSchema.parse({ ...outcome, attempts })),
    );
  } else {
    console.log(resultPrefix + JSON.stringify(outcome));
  }
};

const reportAgentActivity = (event: ControllerAgentActivity) => {
  process.stdout.write('telemetry ' + JSON.stringify(event) + '\n');
};

const openController = async (
  input: RuntimeInvocation,
  stdio: ControllerStdio | undefined,
  cancellation: AbortController,
) => {
  const scopes = input.runtime_group ?? [input.scope];
  const transport =
    stdio ??
    (input.socket_path ? await connectController(input.socket_path, cancellation) : undefined);
  return transport ? controllerChannel(transport, cancellation, scopes) : undefined;
};

type EvaluationOptions = NonNullable<Parameters<typeof executeAssignedEvaluation>[1]>;
type RuntimeResources = Parameters<ControllerChannel['complete']>[1];

const controllerHooks = (
  controller: ControllerChannel | undefined,
  reportsCompletions: boolean,
  readResources: () => Promise<RuntimeResources>,
): Pick<EvaluationOptions, 'onTrialStart' | 'onTrialCompleted'> => ({
  ...(controller
    ? { onTrialStart: async (value) => toJsonValue(await controller.start(value)) }
    : {}),
  ...(controller && reportsCompletions
    ? { onTrialCompleted: async (trial) => controller.complete(trial, await readResources()) }
    : {}),
});

const run = async (
  input: RuntimeInvocation,
  stdio: ControllerStdio | undefined,
  computeScope: ComputeScope | undefined,
) => {
  const { scopes, enforcement } = assertAssignedScopes(input, stdio);
  assertComputeRuntime(input, stdio);
  const { cgroup, bounds } = computeScope ?? (await boundedRuntimeScope());
  await publishLaunchFence(input);
  const cancellation = new AbortController();
  const abort = () => {
    cancellation.abort();
  };
  process.once('SIGTERM', abort);
  process.once('SIGINT', abort);
  const controller = await openController(input, stdio, cancellation);
  const readResources = async () => ({
    ...bounds,
    memory_peak: (await readFile(join(cgroup, 'memory.peak'), 'utf8')).trim(),
  });
  try {
    const result = await executeAssignedEvaluation(input.assignment, {
      signal: cancellation.signal,
      effectiveConcurrency: enforcement.effective_concurrency,
      ...(stdio ? { onAgentActivity: reportAgentActivity } : {}),
      ...controllerHooks(controller, scopes.length > 1 || Boolean(input.compute), readResources),
    });
    const resources = await readResources();
    const outcome = { execution_id: result.execution_id, status: result.status, resources };
    await reportOutcome(input, outcome, stdio ? 'result ' : '');
    if (result.status !== 'completed') {
      process.exitCode = 1;
    }
  } finally {
    await controller?.close();
    process.removeListener('SIGTERM', abort);
    process.removeListener('SIGINT', abort);
  }
};

await main();
