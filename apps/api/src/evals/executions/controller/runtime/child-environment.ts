import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { parseJson } from '@malm/contracts';
import { analysisArtifactLimits } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { kubernetesChild } from '../sandbox/kubernetes-child.ts';
import type { ChildEnvironmentPod } from '../sandbox/kubernetes-child.ts';
import { saveControllerFact } from '../state.ts';
import { ChildPodError } from './child-access.ts';
import type { BoundedChildInput } from './child-input.ts';
import type { ChildPod, ChildPodProfile } from './child-pod-names.ts';
import { ChildRetainError, childOutputName, exportTimeout } from './child-staging.ts';
import type { exportChildOutputs } from './child-staging.ts';
import { childAnalysisOutputSchema } from './child.schema.ts';
import type { ChildPidsLimit } from './child.schema.ts';
import { computeCreatedResourceSchema } from './compute.schema.ts';

/**
 * The controller's side of offline and inspector children, which Malm's Kubernetes
 * environment places, stages, runs and exports. The controller keeps the journal, the
 * node pid refusal, the greeting check, every declared byte count and SHA-256, and the
 * stop proof.
 */

type DeclaredOutput = Parameters<typeof exportChildOutputs>[2][number];
type Exported = Awaited<ReturnType<typeof exportChildOutputs>>;
/** Copies declared outputs from the child into its unit directory, each proven by bytes and SHA-256. */
export type ExportFiles = (outputs: DeclaredOutput[]) => Promise<Exported>;
export type ChildResult = { code: number | null; stdout: string; stderr: string };
type EnvironmentChild = Pick<ChildPod, 'directory' | 'journal' | 'uid'> & {
  environment: ChildEnvironmentPod;
};

/** The environment's profile an offline or inspector intent records; an online intent has none. */
export const childIntentEnvironment = (
  profile: ChildPodProfile,
  request: { directory: string; address?: string | undefined },
) =>
  profile === 'offline' || profile === 'inspector'
    ? {
        environment: {
          profile,
          directory: request.directory,
          ...(request.address ? { address: request.address } : {}),
        },
      }
    : {};

/** Place the pod, journal both objects by UID, and return its handle with the observed pid limit. */
export const placeEnvironmentChild = async (
  config: ExecutionControllerConfig,
  target: {
    unit: string;
    request: Pick<ChildPod, 'entry' | 'directory'>;
    journal: string;
    pids: ChildPidsLimit;
    signal: AbortSignal;
    pod: ChildEnvironmentPod;
  },
) => {
  const { pod, journal, signal } = target;
  const placed = await kubernetesChild.place(config, { pod, journal }, signal);
  if (placed.namespace !== pod.namespace || placed.name !== pod.name) {
    throw new ChildPodError(
      'CHILD_POD_IDENTITY_CHANGED',
      'The placed child differs from its journaled name.',
      journal,
    );
  }
  for (const [kind, uid] of [
    ['pod', placed.uid],
    ['networkpolicy', placed.policy_uid],
  ] as const) {
    await saveControllerFact(
      join(journal, kind + '-created.json'),
      computeCreatedResourceSchema.parse({
        namespace: pod.namespace,
        name: pod.name,
        intent_id: pod.intent_id,
        uid,
      }),
    );
  }
  const handle: ChildPod = {
    unit: target.unit,
    entry: target.request.entry,
    directory: target.request.directory,
    journal,
    pod_pids_limit: target.pids,
    namespace: pod.namespace,
    name: pod.name,
    uid: placed.uid,
    node_name: placed.node_name,
    node_uid: placed.node_uid,
    policy_uid: placed.policy_uid,
    intent_id: pod.intent_id,
    environment: pod,
  };
  return { handle, observed: placed.observed_pod_pids_limit };
};

/**
 * Harbor's exec is not interactive, so the invocation is uploaded as a file and the
 * entry runs once with it as input. The greeting stays the first line, checked after
 * the run; the invocation reached only the pod the environment checked by UID.
 */
const invokeEnvironmentChild = async (
  config: ExecutionControllerConfig,
  run: { input: BoundedChildInput; childPod: EnvironmentChild },
  signal: AbortSignal,
): Promise<ChildResult> => {
  const { input, childPod } = run;
  const invocationFile = join(childPod.directory, '.malm-invocation-' + randomUUID() + '.json');
  await writeFile(invocationFile, JSON.stringify(input.invocation) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  let reply;
  try {
    reply = await kubernetesChild.invoke(
      config,
      {
        pod: childPod.environment,
        journal: childPod.journal,
        uid: childPod.uid,
        entry: input.entry,
        invocationFile,
      },
      signal,
    );
  } finally {
    // The invocation can carry a credential, such as the inspector's read token.
    await rm(invocationFile, { force: true });
  }
  const greeting = 'ready ' + childPod.uid + ' ' + config.CONTROLLER_RUNTIME_SHA256 + '\n';
  if (!reply.stdout.startsWith(greeting)) {
    throw new Error('Child pod stream belongs to a different pod or release.');
  }
  const stdout = reply.stdout.slice(greeting.length);
  if (stdout && !stdout.endsWith('\n')) {
    throw new Error('Runtime closed with an incomplete controller frame or pending request.');
  }
  return { code: reply.code, stdout, stderr: reply.stderr };
};

/**
 * Start the one invoke. `ready` turns true once the invocation may reach the pod, so the
 * caller then stops it with its full proof; before that it discards the pod.
 */
export const startEnvironmentChild = (
  config: ExecutionControllerConfig,
  run: { input: BoundedChildInput; childPod: EnvironmentChild },
  signal: AbortSignal,
) => {
  let invoked = false;
  const result = Promise.resolve().then(() => {
    signal.throwIfAborted();
    invoked = true;
    return invokeEnvironmentChild(config, run, signal);
  });
  return { ready: () => invoked, result };
};

const exportEnvironmentOutput = async (
  config: ExecutionControllerConfig,
  pod: EnvironmentChild,
  output: DeclaredOutput,
) => {
  const path = childOutputName(output.path);
  const exported = await kubernetesChild
    .export(
      config,
      {
        pod: pod.environment,
        journal: pod.journal,
        uid: pod.uid,
        output: { path, max_bytes: output.maxBytes, optional: output.optional ?? false },
      },
      exportTimeout(output.maxBytes),
    )
    .catch((error: unknown) => {
      throw new ChildRetainError(
        'Child output export failed; retain the original pod and journal.',
        { cause: error },
      );
    });
  if (exported.state === 'missing') {
    return undefined;
  }
  if (
    exported.bytes > output.maxBytes ||
    exported.bytes !== (output.bytes ?? exported.bytes) ||
    exported.sha256 !== (output.sha256 ?? exported.sha256)
  ) {
    // The environment published the file after its own byte proof; never keep a mismatch.
    await rm(join(pod.directory, path), { force: true });
    throw new ChildRetainError('Child output differs from its declared byte count or SHA-256.');
  }
  return { path, bytes: exported.bytes, sha256: exported.sha256 };
};

/** The environment streams each declared output into the unit directory within its cap. */
export const environmentExporter =
  (config: ExecutionControllerConfig, pod: EnvironmentChild): ExportFiles =>
  async (outputs) => {
    const written: Exported = [];
    for (const output of outputs) {
      const file = await exportEnvironmentOutput(config, pod, output);
      if (file) {
        written.push(file);
      }
    }
    return written;
  };

/**
 * Export only what the analysis entry declared: its preparation record, or the run's
 * output record plus every file in its bounded artifact inventory.
 * shortcut: this mirrors `exportAnalysisOutputs` for environment pods; the online
 * analyst still exports over kubectl until #144 moves online children.
 */
export const exportEnvironmentAnalysis = async (
  exportFiles: ExportFiles,
  directory: string,
  preparing: boolean,
) => {
  if (preparing) {
    return exportFiles([{ path: 'prepared.json', maxBytes: analysisArtifactLimits.metadata }]);
  }
  const [record] = await exportFiles([
    { path: 'analysis-output.json', maxBytes: analysisArtifactLimits.metadata },
  ]);
  if (!record) {
    throw new ChildRetainError('Analysis output record is missing; retain the pod.');
  }
  let parsed;
  try {
    parsed = childAnalysisOutputSchema.parse(
      parseJson(await readFile(join(directory, 'analysis-output.json'), 'utf8')),
    );
  } catch (error) {
    throw new ChildRetainError('Analysis output record cannot be read; retain the pod.', {
      cause: error,
    });
  }
  const prefix = relative(directory, parsed.directory);
  if (!prefix || prefix.startsWith('..') || isAbsolute(prefix)) {
    throw new ChildRetainError('Analysis output escapes its private directory; retain the pod.');
  }
  const exported = await exportFiles(
    parsed.manifest.files.map((file) => ({
      path: join(prefix, file.path),
      maxBytes: analysisArtifactLimits.bytes,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
  );
  return [record, ...exported];
};
