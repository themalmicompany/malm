import { modelGatewayTlsSecretName } from './lifecycle.ts';
import { helmImage, kubectlEntrypoint, pushToolImage } from './images.ts';
import {
  buildModelGatewayConfig,
  modelConfigSecretName,
  type ModelGatewayConfig,
} from './model-gateway.ts';
import {
  engineReply,
  firstMatch,
  firstReply,
  nodeImageListing,
  type Responder,
} from './registry.fixture.ts';
import {
  anthropicKey,
  apiIp,
  builderContentImage,
  clusterIp,
  dockerAddresses,
  dockerIpFormat,
  kubeconfig,
  pushDigest,
  registryId,
  storedSigningKey,
} from './model-gateway.constants.fixture.ts';

const containerState = (argv: string[]) => {
  if (argv[3] === '{{.Id}}') {
    return { stdout: registryId };
  }
  return argv[3]?.startsWith('{{.State.Status}}') ? { stdout: 'running' } : { stdout: 'malm-cli' };
};

export const runningServer = (argv: string[]): { stdout?: string } => {
  if (argv[0] === 'docker' && argv[1] === 'network' && argv[2] === 'inspect') {
    return { stdout: 'k3d|0' };
  }
  if (argv[0] === 'docker' && argv[1] === 'inspect') {
    return containerState(argv);
  }
  const listing = nodeImageListing(argv);
  return listing === undefined ? {} : { stdout: listing };
};

export const helmReleaseList = (status: string) => ({
  stdout: JSON.stringify([{ name: 'malm', namespace: 'malm', revision: '2', status }]),
});

type GatewayOptions = {
  namespaceExists?: boolean;
  secretExists?: boolean;
  /** What the existing config Secret holds; defaults to the Anthropic key alone. */
  storedConfig?: ModelGatewayConfig;
  createFailure?: string;
  /** Defaults to true: the chart's TLS Secret carries this release's labels. */
  tlsSecretOwned?: boolean;
  tlsSecretExists?: boolean;
};

const gets = (argv: string[], kind: string) => argv.includes('get') && argv.includes(kind);

const dockerIpReply: Responder = (argv) =>
  argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] === dockerIpFormat
    ? { stdout: `${dockerAddresses[argv.at(-1) ?? ''] ?? ''}\n` }
    : undefined;

const builderReply: Responder = (argv) =>
  argv[0] === 'bash' && argv[1]?.endsWith('/build-preparation-builder.sh')
    ? { stdout: `${builderContentImage}\n` }
    : undefined;

const dockerExecReply: Responder = (argv) =>
  argv[0] === 'docker' && argv[1] === 'exec' ? { stdout: 'N\n' } : undefined;

const pushToolReply: Responder = (argv) =>
  argv.includes(pushToolImage) ? { stdout: `${pushDigest}\n` } : undefined;

const helmListReply: Responder = (argv) =>
  argv.includes(helmImage) && argv.includes('list') ? helmReleaseList('deployed') : undefined;

const namespaceReply =
  (options: GatewayOptions): Responder =>
  (argv) =>
    gets(argv, 'namespace')
      ? { stdout: options.namespaceExists ? 'namespace/malm' : '' }
      : undefined;

const tlsSelectorReply =
  (options: GatewayOptions): Responder =>
  (argv) =>
    gets(argv, 'secret') && argv.includes('--selector')
      ? { stdout: options.tlsSecretOwned === false ? '' : `secret/${modelGatewayTlsSecretName}\n` }
      : undefined;

const storedConfigReply =
  (options: GatewayOptions): Responder =>
  (argv) => {
    if (!gets(argv, 'secret') || !argv.includes(modelConfigSecretName)) {
      return undefined;
    }
    if (argv.includes('--ignore-not-found')) {
      return { stdout: options.secretExists ? `secret/${modelConfigSecretName}\n` : '' };
    }
    const stored = options.storedConfig ?? {
      signingKey: storedSigningKey,
      providers: buildModelGatewayConfig({ anthropic: anthropicKey }).providers,
    };
    return { stdout: Buffer.from(JSON.stringify(stored)).toString('base64') };
  };

const tlsSecretReply =
  (options: GatewayOptions): Responder =>
  (argv) =>
    gets(argv, 'secret') && argv.includes(modelGatewayTlsSecretName)
      ? { stdout: options.tlsSecretExists === false ? '' : `secret/${modelGatewayTlsSecretName}\n` }
      : undefined;

const serviceReply: Responder = (argv) =>
  gets(argv, 'service')
    ? { stdout: `${argv.includes('malm-api') ? apiIp : clusterIp}\n` }
    : undefined;

const endpointsReply: Responder = (argv) =>
  gets(argv, 'endpointslices.discovery.k8s.io') ? { stdout: '10.42.1.2 10.42.0.2 ' } : undefined;

const createFailureReply =
  (options: GatewayOptions): Responder =>
  (argv) =>
    argv.includes('create') && argv.includes('-f') && options.createFailure !== undefined
      ? { code: 1, stderr: options.createFailure }
      : undefined;

const kubectlReply = (options: GatewayOptions): Responder => {
  const match = firstMatch([
    namespaceReply(options),
    tlsSelectorReply(options),
    storedConfigReply(options),
    tlsSecretReply(options),
    serviceReply,
    endpointsReply,
    createFailureReply(options),
  ]);
  return (argv, calls) => (argv.includes(kubectlEntrypoint) ? match(argv, calls) : undefined);
};

/**
 * A fresh k3d run with the gateway: no namespace or Secret exists yet, and the
 * gateway Service reports `10.43.0.9` after the first install phase.
 */
export const gatewayRespond = (options: GatewayOptions = {}) =>
  firstReply([
    dockerIpReply,
    builderReply,
    engineReply(kubeconfig),
    dockerExecReply,
    pushToolReply,
    helmListReply,
    kubectlReply(options),
  ]);
