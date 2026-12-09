import { join } from 'node:path';
import {
  apiImageRepository,
  controllerImageRepository,
  helmImage,
  k3sImage,
  kubectlEntrypoint,
} from './images.ts';
import {
  buildModelGatewayConfig,
  modelConfigRevision,
  modelConfigSecretName,
} from './model-gateway.ts';
import { localRegistryAddress } from './pki.ts';
import { serverDirectory, serverKubeconfigPath } from './state.ts';
import {
  anthropicKey,
  apiIp,
  clusterIp,
  contentTag,
  controllerImages,
  pushDigest,
  runtimeSha256,
  storedSigningKey,
} from './model-gateway.constants.fixture.ts';

export const kubectlBase = (
  options: {
    stdin?: boolean;
    network?: string;
    kubeconfig?: string;
    context?: string;
  } = {},
) => [
  'docker',
  'run',
  '--rm',
  ...(options.stdin ? ['-i'] : []),
  '--network',
  options.network ?? 'k3d-malm',
  '--volume',
  `${options.kubeconfig ?? serverKubeconfigPath()}:/kubeconfig:ro`,
  '--entrypoint',
  kubectlEntrypoint,
  k3sImage,
  '--kubeconfig',
  '/kubeconfig',
  '--context',
  options.context ?? 'k3d-malm',
  '--namespace',
  'malm',
];

export const helmCommand = (
  values: string[],
  options: { phase?: 'replace' | 'upgrade'; network?: string; controller?: string[] } = {},
) => [
  'docker',
  'run',
  '--rm',
  ...(options.network === undefined ? [] : ['--network', options.network]),
  '--volume',
  `${serverKubeconfigPath()}:/kubeconfig:ro`,
  '--volume',
  `${join(serverDirectory(), 'chart')}:/chart:ro`,
  helmImage,
  ...(options.phase === 'replace' ? ['install', '--replace'] : ['upgrade']),
  ...(options.phase === undefined ? ['--install'] : []),
  'malm',
  '/chart',
  '--namespace',
  'malm',
  ...(options.phase === 'upgrade' ? [] : ['--create-namespace']),
  '--kubeconfig',
  '/kubeconfig',
  '--kube-context',
  'k3d-malm',
  ...values,
  // Every local `malm server up` install enables CLI-owned plan Secrets.
  '--set',
  'api.localPlanSecrets=true',
  '--set-json',
  'api.executionModels=[]',
  ...(options.controller ?? []),
  '--wait',
  '--wait-for-jobs',
  '--timeout',
  '10m',
];

export const baseValues = [
  '--set',
  `image.repository=${apiImageRepository}`,
  '--set',
  `image.tag=${contentTag}`,
  '--set',
  'postgresql.image.repository=mirror.gcr.io/library/postgres',
  '--set',
  'redis.image.repository=mirror.gcr.io/library/redis',
  '--set',
  'api.service.type=NodePort',
  '--set',
  'api.service.nodePort=31300',
  '--set',
  'api.publicOrigin=http://127.0.0.1:3100',
  '--set',
  'api.connectionOauthRedirectUri=http://127.0.0.1:3100/v1/connections/oauth/callback',
  '--set',
  'connections.existingSecret=malm-connections',
];

/** What a re-run adds: the revision of the default stored config, which the gateway pod template carries. */
export const storedRevisionValues = [
  '--set',
  `modelGateway.podAnnotations.malm\\.io/model-config-revision=${modelConfigRevision({ signingKey: storedSigningKey, providers: buildModelGatewayConfig({ anthropic: anthropicKey }).providers })}`,
];

export const gatewayValues = [
  '--set',
  'modelGateway.enabled=true',
  '--set',
  `modelGateway.modelConfig.existingSecret=${modelConfigSecretName}`,
  '--set',
  'controller.model.ca.existingSecret=malm-model-gateway-tls',
];

export const configuredValues = [
  ...gatewayValues,
  '--set',
  `controller.model.baseUrl=https://${clusterIp}:3110`,
  '--set',
  `modelGateway.tls.ipAddresses[0]=${clusterIp}`,
  '--set',
  `modelGateway.podAnnotations.malm\\.io/gateway-address=${clusterIp}`,
];

export const controllerValues = (
  id: string | undefined,
  models: string[] = ['claude-sonnet-5-5'],
  reviewModels: string[] = models,
) =>
  [
    'controller.enabled=true',
    'controller.localInstall=true',
    'controller.admissionEnabled=true',
    'controller.trialApparmor=local-unavailable',
    `controller.id=${id ?? ''}`,
    `controller.image.repository=${localRegistryAddress}/${controllerImageRepository}`,
    `controller.image.digest=${pushDigest}`,
    `controller.computeImage=${controllerImages.compute}`,
    `controller.runtimeSha256=${runtimeSha256}`,
    `preparation.builder.image=${controllerImages.builder}`,
    'preparation.pods.enabled=true',
    'preparation.networkPolicy.apiServerEndpoints[0].cidr=172.18.0.2/32',
    'preparation.networkPolicy.apiServerEndpoints[0].port=6443',
    'preparation.networkPolicy.dnsEndpoints[0].cidr=10.42.0.2/32',
    'preparation.networkPolicy.dnsEndpoints[0].port=53',
    'preparation.networkPolicy.dnsEndpoints[1].cidr=10.42.1.2/32',
    'preparation.networkPolicy.dnsEndpoints[1].port=53',
    `controller.registry.endpoint=https://${localRegistryAddress}`,
    'controller.registry.caSecret.name=malm-registry-ca',
    'controller.registry.clientSecret.name=malm-registry-push',
    'controller.networkPolicy.apiServerEndpoints[0].cidr=172.18.0.2/32',
    'controller.networkPolicy.apiServerEndpoints[0].port=6443',
    'controller.protectedAddresses[0]=172.18.0.2',
    'controller.protectedAddresses[1]=172.18.0.3',
    'controller.protectedAddresses[2]=172.18.0.5',
    'controller.protectedAddresses[3]=172.18.0.4',
    `controller.protectedAddresses[4]=${apiIp}`,
    `controller.protectedAddresses[5]=${clusterIp}`,
    'controller.nodeProxyAccess.enabled=true',
    'trials.storageClass.create=true',
  ]
    .flatMap((value) => ['--set', value])
    .concat([
      '--set-json',
      `api.executionModels=${JSON.stringify(models)}`,
      '--set-json',
      `api.reviewModels=${JSON.stringify(reviewModels)}`,
    ]);
