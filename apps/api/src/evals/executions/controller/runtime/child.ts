import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { parseJson } from '@malm/contracts';
import type { ControllerRuntimeReply } from '@malm/eval-contracts';
import {
  controllerReportReplySchema,
  executionResourcesSchema,
  controllerSavedGradeReplySchema,
  controllerSavedJudgeInvocationSchema,
  analysisExecutionSchema,
  linearObservationInvocationSchema,
  savedCheckpointLimits,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerChildEnvironment, controllerKubectlArgs } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import { prepareComputeExec } from './compute.ts';
import { stopComputeRuntime } from './compute-lifecycle.ts';
import { prepareComputeCapture } from './compute-capture.ts';
import type { ComputeAllocation } from './compute.schema.ts';
import {
  assertPreparationPodUid,
  preparationPodNamespace,
  prepareChildPod,
  preparePreparationPod,
  releaseChildPod,
  stopChildPod,
  ChildPodError,
} from './child-pod.ts';
import type { ChildEntry, ChildPod, ChildPodProfile, PreparationPod } from './child-pod.ts';
import {
  childRetainedSchema,
  gradeInvocationFilesSchema,
  gradeManifestSchema,
} from './child.schema.ts';
import {
  ChildRetainError,
  exportAnalysisOutputs,
  exportChildOutputs,
  stageChildInputs,
} from './child-staging.ts';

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

export const controllerChildPodRoute = (input: {
  entry: string;
  recovering: boolean;
}): ChildPodRoute | undefined => {
  switch (input.entry) {
    case 'controller-report.js':
    case 'controller-grade.js':
    case 'controller-analysis-prepare.js':
      return { entry: input.entry, profile: 'offline' };
    case 'controller-judge.js':
    case 'controller-analysis.js':
      return {
        entry: input.entry,
        profile: input.recovering ? 'offline' : 'online',
      };
    case 'linear-inspector.js':
      return { entry: input.entry, profile: 'inspector' };
    case 'controller-prepare.js':
      return { entry: input.entry, profile: 'preparation' };
    default:
      return undefined;
  }
};

/** Task/capture children stay unprivileged; only the sealed preparation coordinator uses root. */
export const runBoundedChild = async (
  config: ExecutionControllerConfig,
  input: {
    unit: string;
    directory: string;
    entry:
      | 'kubernetes.js'
      | 'trial-capture.js'
      | 'controller-prepare.js'
      | 'controller-report.js'
      | 'controller-grade.js'
      | 'controller-judge.js'
      | 'controller-analysis-prepare.js'
      | 'controller-analysis.js'
      | 'linear-inspector.js';
    invocation: object;
    dispatch?: (line: string) => Promise<ControllerRuntimeReply>;
    compute?: Omit<Parameters<typeof prepareComputeExec>[1], 'invocation'>;
    computeCapture?: ComputeAllocation;
    /** The controller's own reviewer placement for an online child. */
    reviewer?: { name: string; node: string };
    diskMiB?: number;
    observe?: (line: string) => void;
  },
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  const preparation = input.entry === 'controller-prepare.js';
  const report = input.entry === 'controller-report.js';
  const grading = input.entry === 'controller-grade.js';
  const judging = input.entry === 'controller-judge.js';
  const analysis = input.entry === 'controller-analysis.js';
  const analysisPreparing = input.entry === 'controller-analysis-prepare.js';
  const inspector = input.entry === 'linear-inspector.js';
  if ((analysis || analysisPreparing) && !/^malm-analysis-[a-f0-9]{32}$/u.test(input.unit)) {
    throw new Error('Analysis requires its original scoped unit.');
  }
  const recovering =
    (judging &&
      controllerSavedJudgeInvocationSchema.parse(input.invocation).recovery !== undefined) ||
    (analysis && analysisExecutionSchema.parse(input.invocation).recovery !== undefined);
  if (report && !/^malm-report-[a-f0-9]{32}$/u.test(input.unit)) {
    throw new Error('Offline reporting requires its original scoped unit.');
  }
  if (
    (grading || judging) &&
    !/^malm-saved-grade-[a-f0-9]{32}(?:-[a-f0-9]{32})?$/u.test(input.unit)
  ) {
    throw new Error('Saved grading requires its original scoped unit.');
  }
  if (preparation && !/^malm-preparation-[a-f0-9]{32}$/u.test(input.unit)) {
    throw new Error('Trusted preparation requires its scoped coordinator unit.');
  }
  if (inspector && !/^malm-observe-[a-f0-9]{32}$/u.test(input.unit)) {
    throw new Error('Linear observation requires its controller-minted scoped unit.');
  }
  if (inspector && (input.dispatch || input.compute || input.computeCapture)) {
    throw new Error('Linear observation requires its sealed single-shot child.');
  }
  const observation = inspector ? linearObservationInvocationSchema.parse(input.invocation) : null;
  if (input.compute && (input.entry !== 'kubernetes.js' || !input.dispatch)) {
    throw new Error('Compute execution requires the sealed framed runtime.');
  }
  if (
    input.computeCapture &&
    (input.entry !== 'trial-capture.js' || input.dispatch || input.compute)
  ) {
    throw new Error('Compute capture requires the sealed offline capture entry.');
  }
  const compute = input.compute
    ? await prepareComputeExec(config, { ...input.compute, invocation: input.invocation }, signal)
    : undefined;
  const capture = input.computeCapture
    ? await prepareComputeCapture(config, input.computeCapture, input.invocation, signal)
    : undefined;
  const remote = compute ?? capture;
  // A unit runs more than one sealed entry, so the pod route is per entry. The
  // reviewer pod and its placed node come from the controller's placement record,
  // never from the child or its invocation.
  const podRoute = controllerChildPodRoute({ entry: input.entry, recovering });
  const reviewer = podRoute?.profile === 'online' ? input.reviewer : undefined;
  const preparationPod = podRoute?.profile === 'preparation';
  const diskMiB = input.diskMiB ?? 0;
  if (podRoute && diskMiB < 1) {
    throw new Error('Pod child execution requires its bounded working-directory size.');
  }
  if (preparationPod) {
    // The chart renders the preparation namespace only when preparation.pods is
    // enabled. Never target a namespace that was not rendered.
    preparationPodNamespace(config);
    const operation = 'operation' in input.invocation ? input.invocation.operation : undefined;
    if (operation !== 'prepare') {
      throw new ChildPodError(
        'PREPARATION_POD_OBSERVE_UNAVAILABLE',
        'Preparation recovery reads the coordinator pod journal; there is no observe entry.',
      );
    }
  }
  signal.throwIfAborted();
  let childPod: ChildPod | PreparationPod | undefined;
  if (podRoute) {
    if (preparationPod) {
      const request = 'request' in input.invocation ? input.invocation.request : undefined;
      const resources =
        typeof request === 'object' && request !== null && 'resources' in request
          ? request.resources
          : undefined;
      const { cpu_millis, memory_mib, disk_mib } = executionResourcesSchema.parse(resources);
      childPod = await preparePreparationPod(
        config,
        {
          unit: input.unit,
          directory: input.directory,
          diskMiB: disk_mib,
          cpuMillis: cpu_millis,
          memoryMiB: memory_mib,
        },
        signal,
      );
    } else {
      childPod = await prepareChildPod(
        config,
        {
          unit: input.unit,
          entry: podRoute.entry,
          profile: podRoute.profile,
          directory: input.directory,
          diskMiB,
          ...(observation ? { address: observation.address } : {}),
          ...(reviewer ? { reviewer } : {}),
          ...(podRoute.profile === 'online' ? { egress: config.CONTROLLER_KUBE_API_EGRESS } : {}),
        },
        signal,
      );
    }
  }
  if (childPod && !inspector) {
    try {
      if (preparationPod) {
        await assertPreparationPodUid(config, childPod);
      }
      await stageChildInputs(config, childPod, signal);
    } catch (error) {
      // A replacement with another UID is never touched, including by cleanup.
      if (error instanceof ChildPodError && error.code === 'PREPARATION_POD_UID_CHANGED') {
        throw error;
      }
      // The pod never received its invocation: delete it by UID and retain nothing.
      await releaseChildPod(config, childPod).catch((cleanup: unknown) => {
        throw new ChildPodError(
          'CHILD_POD_CLEANUP_UNCONFIRMED',
          (error instanceof Error ? error.message : 'Child staging failed.') +
            ' Cleanup also failed: ' +
            (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
          childPod.journal,
        );
      });
      throw error;
    }
  }
  if (preparationPod && childPod) {
    // Re-read the live UID immediately before the invocation exec. A transient
    // read failure still releases this pod by UID; a changed UID is never touched.
    try {
      await assertPreparationPodUid(config, childPod);
    } catch (error) {
      if (error instanceof ChildPodError && error.code === 'PREPARATION_POD_UID_CHANGED') {
        throw error;
      }
      await releaseChildPod(config, childPod).catch((cleanup: unknown) => {
        throw new ChildPodError(
          'CHILD_POD_CLEANUP_UNCONFIRMED',
          (error instanceof Error ? error.message : 'Preparation UID check failed.') +
            ' Cleanup also failed: ' +
            (cleanup instanceof Error ? cleanup.message : 'unknown error.'),
          childPod.journal,
        );
      });
      throw error;
    }
  }
  // Every child runs in a pod: the runtime and its capture in their compute
  // placement, every other entry in its own child pod.
  const args = childPod
    ? [
        ...controllerKubectlArgs(config),
        '-n',
        childPod.namespace,
        'exec',
        '-i',
        'pod/' + childPod.name,
        '-c',
        'runtime',
        '--',
        // The entry must not be the exec session's own process: when that
        // process reads stdin, kubectl cuts the stream short and still exits 0
        // (FOUND-324 proof). A waiting shell forks it and keeps the session.
        ...(preparationPod
          ? [
              '/bin/sh',
              '-c',
              '[ "$MALM_RUNTIME_POD_UID" = "$1" ] || { echo "preparation pod UID mismatch" >&2; exit 126; }; shift; "$@"; exit $?',
              'sh',
              childPod.uid,
            ]
          : ['/bin/sh', '-c', '"$@"; exit $?', 'sh']),
        '/usr/local/bin/node',
        '/opt/malm/eval/dist/' + input.entry,
      ]
    : remote
      ? [
          ...controllerKubectlArgs(config),
          '-n',
          remote.namespace,
          'exec',
          '-i',
          'pod/' + remote.name,
          '-c',
          'runtime',
          '--',
          '/bin/sh',
          '-c',
          '"$@"; exit $?',
          'sh',
          '/usr/local/bin/node',
          '/opt/malm/eval/dist/' + input.entry,
          '--compute-stdio',
        ]
      : undefined;
  if (!args) {
    throw new Error(`${input.entry} has no pod route or compute placement.`);
  }
  const child = spawn(config.CONTROLLER_KUBECTL, args, {
    env: controllerChildEnvironment(config),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let failure: Error | undefined;
  const lifecycle = { stopping: false };
  const stop = () => {
    if (lifecycle.stopping) {
      return;
    }
    lifecycle.stopping = true;
    // Disconnect the stream. The retained pod still needs its original stop proof.
    child.kill('SIGTERM');
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  let stdout = '',
    stderr = '';
  const { dispatch } = input;
  const handlers = new Set<Promise<void>>();
  let partial = '';
  // A preparation coordinator receives its invocation immediately and writes one
  // plain result line; every other pod child proves its identity with a greeting.
  let ready = preparationPod;
  const greeting = childPod
    ? 'ready ' + childPod.uid + ' ' + config.CONTROLLER_RUNTIME_SHA256
    : remote?.greeting;
  const framedOutput = (value: string) => {
    partial += value;
    for (let newline = partial.indexOf('\n'); newline >= 0; newline = partial.indexOf('\n')) {
      const line = partial.slice(0, newline);
      partial = partial.slice(newline + 1);
      if (!ready) {
        if (line !== greeting) {
          throw new Error(
            childPod
              ? 'Child pod stream belongs to a different pod or release.'
              : 'Compute runtime stream belongs to a different pod or release.',
          );
        }
        signal.throwIfAborted();
        ready = true;
        const invocation = JSON.stringify(childPod ? input.invocation : remote?.invocation) + '\n';
        if (capture || childPod) {
          child.stdin.end(invocation);
        } else {
          child.stdin.write(invocation);
        }
        continue;
      }
      if (childPod) {
        stdout += line + '\n';
        continue;
      }
      if (!stdout && line.startsWith('telemetry ') && Buffer.byteLength(line) <= 1024) {
        try {
          input.observe?.(line.slice('telemetry '.length));
        } catch {
          /* Monitoring cannot change execution authority. */
        }
        continue;
      }
      if (!stdout && line.startsWith('request ') && Buffer.byteLength(line) <= 65536) {
        if (!dispatch) {
          throw new Error('Runtime has no controller channel.');
        }
        const handler = dispatch(line.slice('request '.length))
          .then((reply) => {
            if (!failure && !child.stdin.destroyed) {
              child.stdin.write(JSON.stringify(reply) + '\n');
            }
          })
          .catch((error: unknown) => {
            failure ??= error instanceof Error ? error : new Error('Runtime coordination failed.');
            stop();
          });
        handlers.add(handler);
        void handler.then(() => handlers.delete(handler));
      } else if (!stdout && line.startsWith('result ') && handlers.size === 0) {
        stdout = line.slice('result '.length);
      } else {
        throw new Error('Unexpected runtime controller frame.');
      }
    }
  };
  for (const [stream, write] of [
    [child.stdout, framedOutput],
    [
      child.stderr,
      (value: string) => {
        stderr += value;
      },
    ],
  ] as const) {
    const decoder = new StringDecoder('utf8');
    stream.on('data', (data: Buffer) => {
      if (failure) {
        return;
      }
      try {
        write(decoder.write(data));
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error('Invalid runtime output.');
        stop();
      }
    });
  }
  child.stdin.on('error', () => {
    failure ??= new Error('Runtime invocation transfer failed.');
    stop();
  });
  if (preparationPod) {
    child.stdin.end(JSON.stringify(input.invocation) + '\n');
  }
  let retain = false;
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (!ready || partial || handlers.size > 0) {
      throw new Error('Runtime closed with an incomplete controller frame or pending request.');
    }
    if (failure) {
      throw failure;
    }
    if (childPod && code === 0 && !preparationPod) {
      let written: { path: string; bytes: number; sha256: string }[] = [];
      if (analysis || analysisPreparing) {
        written = await exportAnalysisOutputs(config, childPod, analysisPreparing);
      } else if (report) {
        written = await exportReportOutputs(config, childPod, parseJson(stdout), diskMiB);
      } else if (!inspector) {
        written = await exportGradeOutputs(
          config,
          childPod,
          parseJson(stdout),
          input.invocation,
          diskMiB,
        );
      }
      if (written.length > 0) {
        await saveControllerFact(join(childPod.journal, 'outputs.json'), {
          files: written,
          observed_at: new Date().toISOString(),
        });
      }
    }
    return { code, stdout, stderr };
  } catch (error) {
    retain = error instanceof ChildRetainError;
    if (retain && error instanceof ChildRetainError && childPod) {
      // The pod holds unproven output: journal the fact so no later stop site deletes it.
      await saveControllerFact(
        join(childPod.journal, 'retained.json'),
        childRetainedSchema.parse({
          reason: error.message,
          observed_at: new Date().toISOString(),
        }),
      );
    }
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    if (childPod) {
      if (!ready || preparationPod) {
        // The pod never received its invocation, or its UID-checked deletion is the
        // preparation stop proof: delete it by UID and retain nothing.
        await releaseChildPod(config, childPod);
      } else if (!retain && 'policy_uid' in childPod) {
        await stopChildPod(config, childPod);
      }
    } else if (compute) {
      await stopComputeRuntime(config, compute.allocation);
    }
  }
};

/** The report reply contract caps the rendered page itself. */
const reportReplyBytes = 128 * 1024;
/** Every other exported child output is bounded by the action's own disk allocation. */
const childWorkspaceBytes = (diskMiB: number) => diskMiB * 1024 ** 2;

const exportReportOutputs = async (
  config: ExecutionControllerConfig,
  pod: Parameters<typeof exportChildOutputs>[1],
  reply: unknown,
  diskMiB: number,
) => {
  const parsed = controllerReportReplySchema.parse(reply);
  if (parsed.path !== join(pod.directory, 'report.html')) {
    throw new ChildRetainError('Report reply escapes its private directory; retain the pod.');
  }
  const outputs = [
    {
      path: 'report.html',
      maxBytes: reportReplyBytes,
      sha256: parsed.sha256,
      bytes: parsed.bytes,
    },
    ...(parsed.interactive
      ? [
          {
            path: parsed.interactive.path,
            maxBytes: childWorkspaceBytes(diskMiB),
            sha256: parsed.interactive.sha256,
            bytes: parsed.interactive.bytes,
          },
        ]
      : []),
  ];
  const written = await exportChildOutputs(config, pod, outputs);
  if (parsed.interactive && !written.some((file) => file.path === parsed.interactive?.path)) {
    throw new ChildRetainError('Interactive report export is missing; retain the pod.');
  }
  return written;
};

const exportGradeOutputs = async (
  config: ExecutionControllerConfig,
  pod: Parameters<typeof exportChildOutputs>[1],
  reply: unknown,
  invocation: object,
  diskMiB: number,
) => {
  const parsed = controllerSavedGradeReplySchema.parse(reply);
  if (parsed.path !== join(pod.directory, 'saved-grading.json')) {
    throw new ChildRetainError('Grading reply escapes its private directory; retain the pod.');
  }
  const checkpoint = await exportChildOutputs(config, pod, [
    {
      path: 'saved-grading.json',
      maxBytes: savedCheckpointLimits.metadata,
      sha256: parsed.sha256,
      bytes: parsed.bytes,
    },
  ]);
  let manifest;
  try {
    manifest = gradeManifestSchema.parse(
      parseJson(await readFile(join(pod.directory, 'saved-grading.json'), 'utf8')),
    );
  } catch (error) {
    throw new ChildRetainError('Saved grading checkpoint cannot be read; retain the pod.', {
      cause: error,
    });
  }
  const source = gradeInvocationFilesSchema.parse(invocation);
  const previous = new Set(
    (source.baseline?.files ?? source.source.files).map((file) => file.sha256),
  );
  const outputs = manifest.files
    .filter((file) => !previous.has(file.sha256))
    .map((file) => ({
      path: file.path,
      maxBytes: childWorkspaceBytes(diskMiB),
      sha256: file.sha256,
      bytes: file.bytes,
    }));
  const exported = await exportChildOutputs(config, pod, outputs);
  return [...checkpoint, ...exported];
};
