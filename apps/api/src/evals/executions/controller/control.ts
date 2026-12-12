import { execFile, spawn, type ExecFileException } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { kubernetesControlRequestSchema } from '@malm/eval-contracts';
import type { KubernetesControlRequest } from '@malm/eval-contracts';
import { ApiError, parseJson } from '@malm/contracts';
import { computeNamespace } from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { saveControllerFact } from './state.ts';
import { computeControlSchema } from './runtime/compute.schema.ts';
import type { ComputeControlRequest } from './runtime/compute.schema.ts';
import { childControlSchema } from './runtime/child.schema.ts';
import type { ChildControlRequest } from './runtime/child.schema.ts';

/** The pod ServiceAccount mount; a kubeconfig is not required inside the cluster. */
export const controllerInClusterTokenPath = '/var/run/secrets/kubernetes.io/serviceaccount/token';
export const controllerInClusterCaPath = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';

/** kubectl reads the pod ServiceAccount itself when no kubeconfig is configured. */
export const controllerKubectlArgs = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_KUBECONFIG'>,
) => (config.CONTROLLER_KUBECONFIG ? ['--kubeconfig', config.CONTROLLER_KUBECONFIG] : []);

/** Kubernetes clients that cannot infer in-cluster mode from their environment. */
export const controllerKubernetesKubeconfig = (config: ExecutionControllerConfig) =>
  config.CONTROLLER_KUBECONFIG ?? controllerInClusterTokenPath;

/** Host installs keep their child kubeconfig; pods get one generated from the scoped token. */
export const controllerChildKubeconfig = (config: ExecutionControllerConfig) =>
  config.CONTROLLER_CHILD_KUBECONFIG ??
  join(config.CONTROLLER_STATE_DIRECTORY, 'kubeconfig', 'child.kubeconfig');

/**
 * Children get the fixed runtime environment. Pod mode also passes the cluster
 * endpoints kubectl and the Python client need to detect in-cluster access;
 * host mode stays byte-identical because it always has a kubeconfig.
 */
export const controllerChildEnvironment = (
  config: Pick<ExecutionControllerConfig, 'CONTROLLER_KUBECONFIG'>,
  env: NodeJS.ProcessEnv = process.env,
) => {
  const child: NodeJS.ProcessEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' };
  if (config.CONTROLLER_KUBECONFIG) {
    return child;
  }
  for (const name of ['KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT']) {
    const value = env[name];
    if (value) {
      child[name] = value;
    }
  }
  return child;
};

const execute = promisify(execFile);
export const controllerKubectl = (config: ExecutionControllerConfig, args: string[]) =>
  execute(config.CONTROLLER_KUBECTL, [...controllerKubectlArgs(config), ...args], {
    env: controllerChildEnvironment(config),
    timeout: 30000,
    maxBuffer: 1024 ** 2,
  });

/** Record a failed helper run and return the failure the caller should see. */
const recordControlFailure = (
  config: ExecutionControllerConfig,
  operation: string,
  { error, stderr }: { error: ExecFileException; stderr: string },
) => {
  const directory = join(config.CONTROLLER_STATE_DIRECTORY, 'diagnostics');
  // A stable plan-Secret code from the helper (including a wrapped
  // timeout) reaches the trial failure instead of a generic message.
  const planCode = (
    [
      'TRIAL_PLAN_SECRET_INVALID',
      'TRIAL_PLAN_SECRET_MISSING',
      'TRIAL_PLAN_SECRET_READ_FAILED',
    ] as const
  ).find((code) => stderr.includes(code));
  const failure = planCode
    ? new ApiError(
        409,
        planCode,
        'The Claude plan Secret failed verification before the trial could start.',
      )
    : error.killed || error.signal
      ? new ApiError(
          504,
          'ATTEMPT_COORDINATION_TIMEOUT',
          'Kubernetes coordination timed out; retain the original launch intent.',
        )
      : new Error('Kubernetes coordination failed; retain the original launch intent.');
  return mkdir(directory, { recursive: true, mode: 0o700 })
    .then(() =>
      saveControllerFact(join(directory, randomUUID() + '.json'), {
        operation,
        code: planCode ?? error.code ?? null,
        signal: error.signal ?? null,
        killed: error.killed ?? false,
        stderr,
      }),
    )
    .then(() => failure);
};

/** The sealed helper receives Kubernetes authority only, never the backend environment. */
export const kubernetesControl = (
  config: ExecutionControllerConfig,
  request: KubernetesControlRequest | ComputeControlRequest | ChildControlRequest,
) => {
  const input =
    request.protocol === 'controller_compute_v1'
      ? computeControlSchema.parse(request)
      : request.protocol === 'controller_child_v1'
        ? childControlSchema.parse(request)
        : kubernetesControlRequestSchema.parse(request);
  return new Promise<ReturnType<typeof parseJson>>((resolve, reject) => {
    const process = execFile(
      config.CONTROLLER_PYTHON,
      [
        join(
          config.CONTROLLER_RUNTIME_DIRECTORY,
          'dist/eval-runtime/execution/kubernetes/kubernetes-control.py',
        ),
      ],
      {
        env: {
          ...controllerChildEnvironment(config),
          PYTHONDONTWRITEBYTECODE: '1',
          ...(input.protocol === 'controller_kubernetes_v1' &&
          config.CONTROLLER_LOCAL_INSTALL === '1'
            ? { CONTROLLER_LOCAL_INSTALL: '1' }
            : {}),
        },
        maxBuffer: 1024 ** 2,
        timeout: 120000,
      },
      (error, stdout, stderr) => {
        if (error) {
          void recordControlFailure(config, input.operation, { error, stderr }).then(
            reject,
            reject,
          );
          return;
        }
        try {
          resolve(parseJson(stdout));
        } catch (error) {
          reject(
            error instanceof Error ? error : new Error('Invalid Kubernetes coordination response.'),
          );
        }
      },
    );
    process.stdin?.on('error', (error) => {
      reject(error);
    });
    process.stdin?.end(JSON.stringify(input));
  });
};

/** One watch wakes pending placements. Each grant still requires a fresh scoped observation. */
export const watchTrialPlacements = (config: ExecutionControllerConfig, shutdown: AbortSignal) => {
  const changes = new EventEmitter();
  const namespace = computeNamespace(config);
  const closed = (async () => {
    while (!shutdown.aborted) {
      const watcher = spawn(
        config.CONTROLLER_KUBECTL,
        [
          ...controllerKubectlArgs(config),
          '-n',
          namespace,
          'get',
          'pods',
          '-l',
          'malm-runtime in (trial,compute)',
          '--watch',
          '--output-watch-events',
          '--request-timeout=60s',
          '-o',
          String.raw`jsonpath={.object.metadata.name}{"\n"}`,
        ],
        {
          env: controllerChildEnvironment(config),
          stdio: ['ignore', 'pipe', 'ignore'],
          signal: shutdown,
        },
      );
      // Abort and spawn errors are followed by close. Pending attempts still reconcile.
      watcher.on('error', () => {});
      const ended = new Promise<void>((resolve) => {
        watcher.once('close', () => {
          resolve();
        });
      });
      const lines = createInterface({ input: watcher.stdout, crlfDelay: Infinity });
      lines.on('line', (name: string) => {
        if (/^(?:trial|runtime)-[a-f0-9]{32}$/u.test(name)) {
          changes.emit(name);
        }
      });
      await ended;
      lines.close();
      await delay(1000, undefined, { signal: shutdown }).catch(() => {});
    }
  })();
  return {
    closed,
    wait: async (pod: string, signal: AbortSignal) => {
      try {
        await once(changes, pod, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
      }
    },
  };
};
