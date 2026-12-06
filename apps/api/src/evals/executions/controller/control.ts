import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { Stats } from 'node:fs';
import { mkdir, chmod, chown, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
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

/** Stable failures distinguish one startup refusal from another. */
export class ControllerAccessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export type ControllerFileIdentity = Pick<Stats, 'dev' | 'gid' | 'ino' | 'mode' | 'uid'>;
export type ControllerFileSystem = {
  stat: (path: string) => Promise<ControllerFileIdentity>;
  realpath: (path: string) => Promise<string>;
  readFile: (path: string) => Promise<Buffer>;
};
const controllerFileSystem: ControllerFileSystem = {
  stat: (path) => stat(path),
  realpath: (path) => realpath(path),
  readFile: (path) => readFile(path),
};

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

const controllerApiServer = (env: NodeJS.ProcessEnv) => {
  const host = env['KUBERNETES_SERVICE_HOST'];
  const port = env['KUBERNETES_SERVICE_PORT'];
  if (
    !host ||
    !port ||
    !/^[0-9]{1,5}$/u.test(port) ||
    (isIP(host) === 0 && !/^[A-Za-z0-9.-]+$/u.test(host))
  ) {
    throw new ControllerAccessError(
      'CONTROLLER_API_SERVER_ADDRESS',
      'KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must address the API server.',
    );
  }
  return `https://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
};

/** Fail closed before any Kubernetes request when the pod has no usable identity. */
export const assertControllerKubernetesAccess = async (
  config: ExecutionControllerConfig,
  env: NodeJS.ProcessEnv = process.env,
  tokenPath = controllerInClusterTokenPath,
  files: ControllerFileSystem = controllerFileSystem,
) => {
  if (config.CONTROLLER_KUBECONFIG) {
    return;
  }
  if (!env['KUBERNETES_SERVICE_HOST'] || !env['KUBERNETES_SERVICE_PORT']) {
    throw new ControllerAccessError(
      'CONTROLLER_KUBERNETES_ENVIRONMENT_MISSING',
      'CONTROLLER_KUBECONFIG is unset and KUBERNETES_SERVICE_HOST/KUBERNETES_SERVICE_PORT are unavailable; mount the pod ServiceAccount or set CONTROLLER_KUBECONFIG.',
    );
  }
  const token = await files.stat(tokenPath).catch(() => {
    throw new ControllerAccessError(
      'CONTROLLER_SERVICE_ACCOUNT_TOKEN_UNAVAILABLE',
      `CONTROLLER_KUBECONFIG is unset and the mounted ServiceAccount token is missing at ${tokenPath}; mount the token or set CONTROLLER_KUBECONFIG.`,
    );
  });
  if (token.uid !== 0 || (token.mode & 0o077) !== 0) {
    throw new ControllerAccessError(
      'CONTROLLER_SERVICE_ACCOUNT_TOKEN_PERMISSIONS',
      `The controller ServiceAccount token at ${tokenPath} must be root-owned and inaccessible to group and others; set automountServiceAccountToken: false, project the token there with defaultMode 0400, and set no pod fsGroup.`,
    );
  }
};

/** Rehearsal and a local install keep their relaxed trust; production must use the private database CA. */
export const assertControllerDatabaseCa = async (
  config: ExecutionControllerConfig,
  files: Pick<ControllerFileSystem, 'stat' | 'realpath'> = controllerFileSystem,
) => {
  if (config.CONTROLLER_REHEARSAL === '1' || config.CONTROLLER_LOCAL_INSTALL === '1') {
    return;
  }
  const path = config.CONTROLLER_DATABASE_CA_PATH;
  const refuseSystemBundle = (candidate: string) => {
    if (
      basename(candidate) === 'ca-certificates.crt' ||
      candidate === '/etc/ssl/certs' ||
      candidate.startsWith('/etc/ssl/certs/') ||
      candidate === '/etc/pki' ||
      candidate.startsWith('/etc/pki/')
    ) {
      throw new ControllerAccessError(
        'CONTROLLER_DATABASE_CA_SYSTEM_BUNDLE',
        `CONTROLLER_DATABASE_CA_PATH must name the private database CA, not the system trust bundle at ${candidate}.`,
      );
    }
  };
  refuseSystemBundle(path);
  const unavailable = () => {
    throw new ControllerAccessError(
      'CONTROLLER_DATABASE_CA_UNAVAILABLE',
      `CONTROLLER_DATABASE_CA_PATH is missing at ${path}; mount the database CA.`,
    );
  };
  // A mounted file may link into the system bundle; judge where it really points.
  const real = await files.realpath(path).catch(unavailable);
  refuseSystemBundle(real);
  const ca = await files.stat(real).catch(unavailable);
  if (ca.uid !== 0 || (ca.mode & 0o022) !== 0) {
    throw new ControllerAccessError(
      'CONTROLLER_DATABASE_CA_PERMISSIONS',
      `The database CA at ${path} must be root-owned and not writable by group or others.`,
    );
  }
};

export const isUnder = (candidate: string, parent: string) => {
  const value = relative(parent, candidate);
  return value !== '' && value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value);
};

const childKubeconfigDocument = (input: { server: string; caData: string; tokenPath: string }) =>
  [
    'apiVersion: v1',
    'kind: Config',
    'clusters:',
    '- name: in-cluster',
    '  cluster:',
    `    certificate-authority-data: ${JSON.stringify(input.caData)}`,
    `    server: ${JSON.stringify(input.server)}`,
    'contexts:',
    '- name: malm-child',
    '  context:',
    '    cluster: in-cluster',
    '    user: malm-child',
    'current-context: malm-child',
    'users:',
    '- name: malm-child',
    '  user:',
    `    tokenFile: ${JSON.stringify(input.tokenPath)}`,
    '',
  ].join('\n');

/**
 * Build the child kubeconfig from the narrower ServiceAccount token. The
 * cluster CA is embedded so children need no access to the controller's
 * root-only ca.crt, and the token file is named instead of copied. The file
 * lives on the state volume as root:malm-runtime 0640 for uid-2000 children.
 */
export const writeControllerChildKubeconfig = async (
  config: ExecutionControllerConfig,
  env: NodeJS.ProcessEnv = process.env,
  assignOwner: (path: string, uid: number, gid: number) => Promise<void> = chown,
  files: ControllerFileSystem = controllerFileSystem,
) => {
  if (config.CONTROLLER_CHILD_KUBECONFIG) {
    return config.CONTROLLER_CHILD_KUBECONFIG;
  }
  const tokenPath = config.CONTROLLER_CHILD_TOKEN_FILE;
  if (!tokenPath) {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_TOKEN_UNSET',
      'CONTROLLER_CHILD_KUBECONFIG is unset; set CONTROLLER_CHILD_TOKEN_FILE to the narrower ServiceAccount token mount.',
    );
  }
  const server = controllerApiServer(env);
  const childReal = await files.realpath(tokenPath).catch(() => {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_TOKEN_UNAVAILABLE',
      `CONTROLLER_CHILD_TOKEN_FILE is unavailable at ${tokenPath}; mount the child ServiceAccount token.`,
    );
  });
  const controllerReal = await files.realpath(controllerInClusterTokenPath).catch(() => {
    throw new ControllerAccessError(
      'CONTROLLER_SERVICE_ACCOUNT_TOKEN_UNAVAILABLE',
      `The controller ServiceAccount token is missing at ${controllerInClusterTokenPath}.`,
    );
  });
  if (childReal === controllerReal || isUnder(childReal, dirname(controllerReal))) {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_TOKEN_SHARED',
      'CONTROLLER_CHILD_TOKEN_FILE must name the narrower ServiceAccount token, never the controller token.',
    );
  }
  const [childToken, controllerToken] = await Promise.all([
    files.stat(tokenPath).catch(() => {
      throw new ControllerAccessError(
        'CONTROLLER_CHILD_TOKEN_UNAVAILABLE',
        `CONTROLLER_CHILD_TOKEN_FILE is unavailable at ${tokenPath}; mount the child ServiceAccount token.`,
      );
    }),
    files.stat(controllerInClusterTokenPath).catch(() => {
      throw new ControllerAccessError(
        'CONTROLLER_SERVICE_ACCOUNT_TOKEN_UNAVAILABLE',
        `The controller ServiceAccount token is missing at ${controllerInClusterTokenPath}.`,
      );
    }),
  ]);
  if (childToken.dev === controllerToken.dev && childToken.ino === controllerToken.ino) {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_TOKEN_SHARED',
      'CONTROLLER_CHILD_TOKEN_FILE must name the narrower ServiceAccount token, never the controller token.',
    );
  }
  const readableByChild =
    (childToken.gid === 2000 && (childToken.mode & 0o040) !== 0) || (childToken.mode & 0o004) !== 0;
  if (!readableByChild || (childToken.mode & 0o002) !== 0) {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_TOKEN_PERMISSIONS',
      `The child ServiceAccount token at ${tokenPath} must be readable by gid 2000 or others and must not be writable by others; project it with defaultMode 0444, set no pod fsGroup and leave runAsUser unset.`,
    );
  }
  const ca = await files.readFile(controllerInClusterCaPath).catch(() => {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_CA_UNAVAILABLE',
      `The cluster CA is missing at ${controllerInClusterCaPath}; mount the ServiceAccount directory.`,
    );
  });
  const path = controllerChildKubeconfig(config);
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o750 });
  await chmod(directory, 0o750);
  await assignOwner(directory, 0, 2000);
  await writeFile(
    path,
    childKubeconfigDocument({
      server,
      caData: ca.toString('base64'),
      tokenPath,
    }),
    { mode: 0o640 },
  );
  await chmod(path, 0o640);
  await assignOwner(path, 0, 2000);
  return path;
};

const execute = promisify(execFile);
export const controllerKubectl = (config: ExecutionControllerConfig, args: string[]) =>
  execute(config.CONTROLLER_KUBECTL, [...controllerKubectlArgs(config), ...args], {
    env: controllerChildEnvironment(config),
    timeout: 30000,
    maxBuffer: 1024 ** 2,
  });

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
          void mkdir(directory, { recursive: true, mode: 0o700 })
            .then(() =>
              saveControllerFact(join(directory, randomUUID() + '.json'), {
                operation: input.operation,
                code: planCode ?? error.code ?? null,
                signal: error.signal ?? null,
                killed: error.killed ?? false,
                stderr,
              }),
            )
            .then(() => {
              reject(failure);
            }, reject);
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
