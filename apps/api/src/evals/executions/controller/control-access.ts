import type { Stats } from 'node:fs';
import { mkdir, chmod, chown, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import type { ExecutionControllerConfig } from './config.schema.ts';
import {
  controllerChildKubeconfig,
  controllerInClusterCaPath,
  controllerInClusterTokenPath,
} from './control.ts';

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

/** Test seams for the host the controller starts on; production uses the real ones. */
export type ControllerAccessHost = {
  env?: NodeJS.ProcessEnv;
  tokenPath?: string;
  assignOwner?: (path: string, uid: number, gid: number) => Promise<void>;
  files?: ControllerFileSystem;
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

const requireClusterEnvironment = (env: NodeJS.ProcessEnv) => {
  if (!env['KUBERNETES_SERVICE_HOST'] || !env['KUBERNETES_SERVICE_PORT']) {
    throw new ControllerAccessError(
      'CONTROLLER_KUBERNETES_ENVIRONMENT_MISSING',
      'CONTROLLER_KUBECONFIG is unset and KUBERNETES_SERVICE_HOST/KUBERNETES_SERVICE_PORT are unavailable; mount the pod ServiceAccount or set CONTROLLER_KUBECONFIG.',
    );
  }
};

/** Fail closed before any Kubernetes request when the pod has no usable identity. */
export const assertControllerKubernetesAccess = async (
  config: ExecutionControllerConfig,
  {
    env = process.env,
    tokenPath = controllerInClusterTokenPath,
    files = controllerFileSystem,
  }: ControllerAccessHost = {},
) => {
  if (config.CONTROLLER_KUBECONFIG) {
    return;
  }
  requireClusterEnvironment(env);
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

/** The child token must resolve to a different file than the controller token. */
const assertSeparateChildToken = async (tokenPath: string, files: ControllerFileSystem) => {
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
  return childToken;
};

const assertDistinctChildToken = async (tokenPath: string, files: ControllerFileSystem) => {
  const childToken = await assertSeparateChildToken(tokenPath, files);
  const readableByChild =
    (childToken.gid === 2000 && (childToken.mode & 0o040) !== 0) || (childToken.mode & 0o004) !== 0;
  if (!readableByChild || (childToken.mode & 0o002) !== 0) {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_TOKEN_PERMISSIONS',
      `The child ServiceAccount token at ${tokenPath} must be readable by gid 2000 or others and must not be writable by others; project it with defaultMode 0444, set no pod fsGroup and leave runAsUser unset.`,
    );
  }
};

const writeChildKubeconfigFile = async (
  path: string,
  document: string,
  assignOwner: NonNullable<ControllerAccessHost['assignOwner']>,
) => {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o750 });
  await chmod(directory, 0o750);
  await assignOwner(directory, 0, 2000);
  await writeFile(path, document, { mode: 0o640 });
  await chmod(path, 0o640);
  await assignOwner(path, 0, 2000);
  return path;
};

/**
 * Build the child kubeconfig from the narrower ServiceAccount token. The
 * cluster CA is embedded so children need no access to the controller's
 * root-only ca.crt, and the token file is named instead of copied. The file
 * lives on the state volume as root:malm-runtime 0640 for uid-2000 children.
 */
export const writeControllerChildKubeconfig = async (
  config: ExecutionControllerConfig,
  {
    env = process.env,
    assignOwner = chown,
    files = controllerFileSystem,
  }: ControllerAccessHost = {},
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
  await assertDistinctChildToken(tokenPath, files);
  const ca = await files.readFile(controllerInClusterCaPath).catch(() => {
    throw new ControllerAccessError(
      'CONTROLLER_CHILD_CA_UNAVAILABLE',
      `The cluster CA is missing at ${controllerInClusterCaPath}; mount the ServiceAccount directory.`,
    );
  });
  return writeChildKubeconfigFile(
    controllerChildKubeconfig(config),
    childKubeconfigDocument({ server, caData: ca.toString('base64'), tokenPath }),
    assignOwner,
  );
};
