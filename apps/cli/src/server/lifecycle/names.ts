import { serverKubeconfigPath } from '../state.ts';

export const serverCluster = 'malm';
export const serverRelease = 'malm';
export const serverContext = 'k3d-malm';
export const serverNamespace = 'malm';
export const k3dApiPort = 6445;
export const registryPort = 5001;
export const apiNodePort = 31300;
export const minimumDockerMemoryBytes = 6 * 1024 ** 3;

export const serverHost = `k3d-${serverCluster}-server-0`;
export const agentHost = `k3d-${serverCluster}-agent-0`;
export const preparationAgentHost = `k3d-${serverCluster}-agent-1`;
export const nodeHosts = [serverHost, agentHost, preparationAgentHost] as const;

export const network = `k3d-${serverCluster}`;
export const kubeconfigMount = '/kubeconfig';
/** Use separate kubelet PID limits for trial and preparation workers. */
export const trialAgentFilter = 'agent:0';
export const childPools = [
  { pids: 192, nodeFilter: trialAgentFilter },
  { pids: 128, nodeFilter: 'agent:1' },
];
export const serverNodeFilter = 'server:0';
export const allNodeFilters = [
  serverNodeFilter,
  ...childPools.map(({ nodeFilter }) => nodeFilter),
].join(';');
export const ownershipLabel = 'malm.io/owner';
export const ownershipValue = 'malm-cli';
export const chartSelector = `app.kubernetes.io/instance=${serverRelease},app.kubernetes.io/name=malm`;
/** The chart-generated gateway TLS Secret and the labels that make it this release's. */
export const modelGatewayTlsSecretName = `${serverRelease}-model-gateway-tls`;
export const gatewayTlsSelector = `app.kubernetes.io/instance=${serverRelease},app.kubernetes.io/component=model-gateway`;

export type ServerPhase =
  'preflight' | 'build' | 'cluster' | 'import' | 'install' | 'admin' | 'profile';

/** The kubeconfig and context every Helm and kubectl call must name explicitly. */
export type ToolTarget = {
  kubeconfig: string;
  context: string;
};

export const k3dTarget = (): ToolTarget => ({
  kubeconfig: serverKubeconfigPath(),
  context: serverContext,
});

/** One origin builder for the chart, the record and the next-step text. */
export const serverOrigin = (port: number): string => `http://127.0.0.1:${String(port)}`;

export const trialNamespaceDefault = 'malm-trials';

/** Every plan Secret the CLI owns, in the trial namespace only. */
export const planSecretSelector = 'app.kubernetes.io/managed-by=malm-cli,malm.dev/execution-id';

export const controllerResumeHint =
  'Check the local release with malm server status and wait for any active Helm operation to finish. If recovery is impossible and you intend to erase the local cluster and its trials, run malm server down, then malm server up.';
