import { join } from 'node:path';
import { expect } from 'vitest';
import {
  helmImage,
  k3dImage,
  k3sImage,
  kubectlEntrypoint,
  pushToolImage,
} from '../../apps/cli/src/server/images.ts';
import { serverDirectory, serverKubeconfigPath } from '../../apps/cli/src/server/state.ts';
import { localRegistryAddress, registryPkiPaths } from '../../apps/cli/src/server/pki.ts';

const dockerSocket = '/var/run/docker.sock';

export const inspectContainer = (name: string, format = '{{.State.Status}}') => [
  'docker',
  'inspect',
  '--format',
  format,
  '--type=container',
  name,
];

export const k3dCommand = (args: string[], socket = dockerSocket, mounts: string[] = []) => [
  'docker',
  'run',
  '--rm',
  '--volume',
  `${socket}:/var/run/docker.sock`,
  ...mounts.flatMap((mount) => ['--volume', mount]),
  k3dImage,
  ...args,
];

/** The PKI files this run's registry create and cluster create mount. */
export const pkiPaths = () => registryPkiPaths();

/**
 * The registry's own config and server certificate. The CA key, the push
 * certificate and the pull certificate are never part of these arguments.
 */
const registryCreateArgs = () => [
  'registry',
  'create',
  'malm-registry',
  '--port',
  '127.0.0.1:5001',
  '--volume',
  `${pkiPaths().config}:/etc/docker/registry/config.yml:ro`,
  '--volume',
  `${pkiPaths().ca}:/certs/ca.crt:ro`,
  '--volume',
  `${pkiPaths().certificate}:/certs/registry.crt:ro`,
  '--volume',
  `${pkiPaths().key}:/certs/registry.key:ro`,
];

export const registryCreate = (socket = dockerSocket) => {
  const marker: unknown = expect.stringMatching(/:\/malm-registry-create-[\da-f-]{36}:ro$/u);
  return [...k3dCommand(registryCreateArgs(), socket), '--volume', marker];
};

/** The CA and pull certificate every node needs, and nothing else. */
const nodeRegistryVolumes = () => [
  `${pkiPaths().ca}:/etc/malm-registry/ca.crt:ro@server:0;agent:0;agent:1`,
  `${pkiPaths().pullCertificate}:/etc/malm-registry/pull.crt:ro@server:0;agent:0;agent:1`,
  `${pkiPaths().pullKey}:/etc/malm-registry/pull.key:ro@server:0;agent:0;agent:1`,
];

const clusterCreateArgs = () => [
  'cluster',
  'create',
  'malm',
  '--agents',
  '2',
  '--no-lb',
  '--subnet',
  'auto',
  '--kubeconfig-update-default=false',
  '--wait',
  '--api-port',
  '127.0.0.1:6445',
  '--port',
  '127.0.0.1:3100:31300@server:0:direct',
  '--registry-config',
  '/registries.yaml',
  '--registry-use',
  'k3d-malm-registry:5000',
  ...nodeRegistryVolumes().flatMap((mount) => ['--volume', mount]),
  '--runtime-label',
  'malm.io/owner=malm-cli@server:0;agent:0;agent:1',
  '--image',
  k3sImage,
  '--k3s-arg',
  '--disable=traefik,metrics-server,servicelb@server:0',
  '--k3s-arg',
  '--tls-san=k3d-malm-server-0@server:0',
  '--k3s-node-label',
  'malm.io/compute=true@agent:0',
  '--k3s-node-label',
  'malm.io/trial-profile=split-v1@agent:0',
  '--k3s-node-label',
  'malm.io/child-pids=192@agent:0',
  '--k3s-arg',
  '--node-taint=malm.io/child-pids=192:NoSchedule@agent:0',
  '--k3s-arg',
  '--kubelet-arg=pod-max-pids=192@agent:0',
  '--k3s-node-label',
  'malm.io/child-pids=128@agent:1',
  '--k3s-arg',
  '--node-taint=malm.io/child-pids=128:NoSchedule@agent:1',
  '--k3s-arg',
  '--kubelet-arg=pod-max-pids=128@agent:1',
];

export const clusterCreate = () =>
  k3dCommand(clusterCreateArgs(), dockerSocket, [`${pkiPaths().registries}:/registries.yaml:ro`]);

export const imageArchive = (name: string) => join(serverDirectory(), 'images', `${name}.tar`);

/** One mTLS push from a saved archive; only mounts carry the certificate paths. */
export const pushCommand = (archive: string, reference: string) => {
  const paths = pkiPaths();
  return [
    'docker',
    'run',
    '--rm',
    '--network',
    'k3d-malm',
    '--volume',
    `${archive}:/image.tar:ro`,
    '--volume',
    `${join(serverDirectory(), 'skopeo-cache')}:/var/lib/containers/cache`,
    '--volume',
    `${paths.ca}:/etc/malm-push/ca.crt:ro`,
    '--volume',
    `${paths.pushCertificate}:/etc/malm-push/client.cert:ro`,
    '--volume',
    `${paths.pushKey}:/etc/malm-push/client.key:ro`,
    pushToolImage,
    'copy',
    '--quiet',
    '--dest-cert-dir',
    '/etc/malm-push',
    '--dest-tls-verify=true',
    '--digestfile',
    '/dev/stdout',
    'docker-archive:/image.tar',
    `docker://${localRegistryAddress}/${reference}`,
  ];
};

export const kubectlBase = (namespace = 'malm') => [
  'docker',
  'run',
  '--rm',
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  '--entrypoint',
  kubectlEntrypoint,
  k3sImage,
  '--kubeconfig',
  '/kubeconfig',
  '--context',
  'k3d-malm',
  '--namespace',
  namespace,
];

/** The same base with kubectl's stdin attached, for a manifest piped in. */
export const kubectlStdinBase = (namespace = 'malm') => {
  const base = kubectlBase(namespace);
  return [...base.slice(0, 3), '-i', ...base.slice(3)];
};

/** Logs run with `--init` and a deterministic name so a leaked container is findable. */
export const logsKubectlBase = (namespace = 'malm') => [
  'docker',
  'run',
  '--rm',
  '--init',
  '--name',
  `malm-logs-${String(process.pid)}`,
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  '--entrypoint',
  kubectlEntrypoint,
  k3sImage,
  '--kubeconfig',
  '/kubeconfig',
  '--context',
  'k3d-malm',
  '--namespace',
  namespace,
];

export const helmBase = () => [
  'docker',
  'run',
  '--rm',
  '--network',
  'k3d-malm',
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  helmImage,
  '--kubeconfig',
  '/kubeconfig',
  '--kube-context',
  'k3d-malm',
];

/** The generated organization name and slug differ on every install. */
export const generatedOrg: unknown = expect.stringMatching(/^Malm [a-f0-9]{6}$/u);
export const generatedSlug: unknown = expect.stringMatching(/^malm-[a-f0-9]{6}$/u);

export const kubectlCommand = () => [
  ...kubectlStdinBase(),
  'exec',
  '--stdin',
  'deploy/malm-api',
  '--',
  'node',
  'dist/auth/built-in/admin.js',
  'create-admin',
  '--email',
  'admin@malm.local',
  '--name',
  'Malm Admin',
  '--org',
  generatedOrg,
  '--slug',
  generatedSlug,
  '--password-source',
  'stdin',
];

export const serverInspection = inspectContainer('k3d-malm-server-0');
export const serverOwnership = inspectContainer(
  'k3d-malm-server-0',
  '{{index .Config.Labels "malm.io/owner"}}',
);
export const agentInspection = inspectContainer('k3d-malm-agent-0');
export const agentOwnership = inspectContainer(
  'k3d-malm-agent-0',
  '{{index .Config.Labels "malm.io/owner"}}',
);
export const preparationAgentInspection = inspectContainer('k3d-malm-agent-1');
export const preparationAgentOwnership = inspectContainer(
  'k3d-malm-agent-1',
  '{{index .Config.Labels "malm.io/owner"}}',
);
export const ownedNodeInspections = [
  serverInspection,
  serverOwnership,
  agentInspection,
  agentOwnership,
  preparationAgentInspection,
  preparationAgentOwnership,
];
export const registryInspection = inspectContainer('k3d-malm-registry', '{{.Id}}');
export const networkInspection = [
  'docker',
  'network',
  'inspect',
  '--format',
  '{{with .Labels}}{{index . "app"}}{{end}}|{{len .Containers}}',
  'k3d-malm',
];
export const networkRemoval = ['docker', 'network', 'rm', 'k3d-malm'];
export const networkSnapshot = (app: string, containers: number) => ({
  stdout: `${app}|${String(containers)}`,
});
