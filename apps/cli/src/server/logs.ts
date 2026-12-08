import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import type { CliError } from '../errors.ts';
import {
  controllerNamespace,
  k3dTarget,
  kubectlContainer,
  redactToolOutput,
  serverError,
  serverNamespace,
  serverRelease,
  type ToolTarget,
} from './lifecycle.ts';
import { runProcess, streamProcess } from './process.ts';
import { podListSchema, serverLogsOptionsSchema, trialPodNameSchema } from './server.schema.ts';

const trialArtifactNote =
  'Trial command output is in the evaluation artifacts; container logs show only the pod wrapper.';

/** One deterministic name per CLI process, so a leaked logs container can be found. */
const logsContainerName = (): string => `malm-logs-${String(process.pid)}`;

type LogsContext = {
  run: typeof runProcess;
  write: (text: string) => void;
  toolTarget: ToolTarget;
  tail: string[];
};

const logsContainer = (context: LogsContext, namespace: string = serverNamespace) =>
  kubectlContainer(namespace, {
    init: true,
    name: logsContainerName(),
    target: context.toolTarget,
  });

const trialPodName = async (
  run: typeof runProcess,
  target: ToolTarget,
  podName: string,
): Promise<{ namespace: string; pod: string }> => {
  const namespace = await controllerNamespace(run, target);
  const result = await run([
    ...kubectlContainer(namespace, { target }),
    'get',
    'pods',
    '--selector',
    `malm.io/runtime-name=${podName}`,
    '--output',
    'json',
  ]);
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    throw serverError(
      'TRIAL_QUERY_FAILED',
      'kubectl could not look up the trial pod.',
      `Check that namespace ${namespace} exists and the controller is running, then retry.`,
      stderr ? { stderr } : {},
    );
  }
  const names = podListSchema
    .parse(parseJson(result.stdout))
    .items.map((pod) => pod.metadata.name)
    .sort((left, right) => left.localeCompare(right));
  const pod = names[0];
  if (!pod) {
    throw serverError(
      'TRIAL_POD_NOT_FOUND',
      `No trial pod named ${podName} is running in ${namespace}.`,
      'List the trial pods with kubectl, then use the runtime or child id from the pod name.',
    );
  }
  return { namespace, pod };
};

const trialInspectFailed = (stderr: string): CliError => {
  const redacted = redactToolOutput(stderr);
  return serverError(
    'TRIAL_INSPECT_FAILED',
    "kubectl could not read the trial pod's status or events.",
    'Check that the controller and its trial namespace are healthy, then retry.',
    redacted ? { stderr: redacted } : {},
  );
};

const trialLogsArgv = async (context: LogsContext, id: string | undefined): Promise<string[]> => {
  const { run, write, toolTarget } = context;
  const parsed = trialPodNameSchema.safeParse(id);
  if (!parsed.success) {
    throw serverError(
      'TRIAL_ID_INVALID',
      'A trial id is a runtime id, runtime-<id> or child-<id>.',
      'Run malm server logs trial <id>, or use api or controller.',
    );
  }
  const found = await trialPodName(run, toolTarget, parsed.data);
  const base = kubectlContainer(found.namespace, { target: toolTarget });
  // Trial commands run through exec, so the container logs only show the wrapper;
  // the pod status, its events and the artifact note explain what happened.
  const podStatus = await run([...base, 'get', 'pod', found.pod]);
  if (podStatus.code !== 0) {
    throw trialInspectFailed(podStatus.stderr);
  }
  write(podStatus.stdout);
  const events = await run([
    ...base,
    'get',
    'events',
    '--field-selector',
    `involvedObject.name=${found.pod}`,
  ]);
  if (events.code !== 0) {
    throw trialInspectFailed(events.stderr);
  }
  write(events.stdout);
  write(`${trialArtifactNote}\n`);
  return [...logsContainer(context, found.namespace), 'logs', found.pod, ...context.tail];
};

const workloadLogsArgv = async (
  context: LogsContext,
  target: 'api' | 'controller',
): Promise<string[]> => {
  if (target === 'controller') {
    // A disabled controller has no Deployment; report it instead of a logs error.
    await controllerNamespace(context.run, context.toolTarget);
  }
  return [...logsContainer(context), 'logs', `deploy/${serverRelease}-${target}`, ...context.tail];
};

/** `malm server logs`: stream one command's output to this terminal. */
export const serverLogs = async (
  target: 'api' | 'controller' | 'trial',
  raw: z.input<typeof serverLogsOptionsSchema>,
  dependencies: {
    run?: typeof runProcess;
    stream?: (argv: string[]) => Promise<number>;
    write?: (text: string) => void;
  } = {},
): Promise<void> => {
  const stream = dependencies.stream ?? streamProcess;
  const options = serverLogsOptionsSchema.parse(raw);
  const context: LogsContext = {
    run: dependencies.run ?? runProcess,
    write: dependencies.write ?? ((text: string) => process.stdout.write(text)),
    toolTarget: k3dTarget(),
    tail: ['--tail', String(options.tail), ...(options.follow ? ['--follow'] : [])],
  };
  const argv =
    target === 'trial'
      ? await trialLogsArgv(context, options.id)
      : await workloadLogsArgv(context, target);
  const code = await stream(argv);
  if (code !== 0) {
    throw serverError(
      'LOGS_UNAVAILABLE',
      `Streaming ${target} logs stopped with exit code ${String(code)}.`,
      'Check that the selected workload exists and is running, then retry.',
    );
  }
};
