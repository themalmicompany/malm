/** Shared configs and host doubles for the controller control tests. */
import {
  mkdir,
  mkdtemp,
  readFile as readFileFs,
  realpath as realpathFs,
  stat as statFs,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { executionControllerConfigSchema } from './config.schema.ts';
import { controllerInClusterCaPath, controllerInClusterTokenPath } from './control.ts';
import type { ControllerFileIdentity, ControllerFileSystem } from './control-access.ts';

export const common = {
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
  CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
  CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
  CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
  CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
};
export const production = {
  ...common,
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_DATABASE_URL:
    'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm?sslmode=verify-full&sslrootcert=/var/lib/malm-controller/postgres-ca.crt',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
export const rehearsal = {
  ...common,
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
};
export const localInstall = {
  ...common,
  CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_LOCAL_INSTALL: '1',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
export const clusterEnv = { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' };
export const hostConfig = executionControllerConfigSchema.parse(production);

export type Sandbox = {
  root: string;
  serviceAccount: string;
  controllerToken: string;
  ca: string;
  childToken: string;
};

export const createSandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp('/tmp/malm-k-');
  const serviceAccount = join(root, 'serviceaccount');
  await mkdir(serviceAccount, { recursive: true });
  const controllerToken = join(serviceAccount, 'token');
  await writeFile(controllerToken, 'controller-token', { mode: 0o600 });
  const ca = join(serviceAccount, 'ca.crt');
  await writeFile(ca, 'fixture-cluster-ca');
  const childDirectory = join(root, 'malm-child');
  await mkdir(childDirectory);
  const childToken = join(childDirectory, 'token');
  await writeFile(childToken, 'child-token', { mode: 0o444 });
  return { root, serviceAccount, controllerToken, ca, childToken };
};

export const sandboxFiles = (
  sandbox: Sandbox,
  options: { controllerToken?: string; childTokenInfo?: Partial<ControllerFileIdentity> } = {},
): ControllerFileSystem => {
  const resolve = (path: string) =>
    path === controllerInClusterTokenPath
      ? (options.controllerToken ?? sandbox.controllerToken)
      : path;
  const statOf = async (path: string) => {
    const info = await statFs(resolve(path));
    return { dev: info.dev, gid: info.gid, ino: info.ino, mode: info.mode, uid: info.uid };
  };
  return {
    stat: async (path) => {
      const info = await statOf(path);
      return path === sandbox.childToken && options.childTokenInfo
        ? { ...info, ...options.childTokenInfo }
        : info;
    },
    realpath: (path) => realpathFs(resolve(path)),
    readFile: (path) => readFileFs(path === controllerInClusterCaPath ? sandbox.ca : path),
  };
};

export const podConfig = (sandbox: Sandbox) =>
  executionControllerConfigSchema.parse({
    ...production,
    CONTROLLER_STATE_DIRECTORY: sandbox.root,
    CONTROLLER_CHILD_TOKEN_FILE: sandbox.childToken,
    CONTROLLER_CHILD_KUBECONFIG: undefined,
    CONTROLLER_KUBECONFIG: undefined,
  });

export const identityFiles = (identity: ControllerFileIdentity): ControllerFileSystem => ({
  stat: () => Promise.resolve(identity),
  realpath: (path) => Promise.resolve(path),
  readFile: () => Promise.resolve(Buffer.alloc(0)),
});

export const tokenIdentity = (
  overrides: Partial<ControllerFileIdentity> = {},
): ControllerFileIdentity => ({
  uid: 0,
  gid: 0,
  mode: 0o100400,
  dev: 1,
  ino: 1,
  ...overrides,
});
