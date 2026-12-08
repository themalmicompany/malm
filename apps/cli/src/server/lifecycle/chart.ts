import { cp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { required } from '../failures.ts';
import { apiImageRepository, helmImage } from '../images.ts';
import { connectionKeysSecretName } from '../connection-keys.ts';
import { modelConfigSecretName, modelGatewayOrigin } from '../model-gateway.ts';
import type { runProcess } from '../process.ts';
import { serverDirectory, serverKubeconfigPath } from '../state.ts';
import {
  apiNodePort,
  kubeconfigMount,
  modelGatewayTlsSecretName,
  network,
  serverContext,
  serverNamespace,
  serverOrigin,
  serverRelease,
} from './names.ts';

/** What the second install phase adds once the gateway Service has an address. */
export type ModelGatewayChartValues = {
  /** The gateway Service ClusterIP the controller calls. */
  address?: string;
  /** Names the provider routes in the config Secret; a change rolls the gateway, which reads the Secret only at startup. */
  configRevision?: string;
};

const chartValues = (options: {
  port: number;
  tag: string;
  modelGateway?: ModelGatewayChartValues;
}): string[] => [
  '--set',
  `image.repository=${apiImageRepository}`,
  '--set',
  `image.tag=${options.tag}`,
  '--set',
  'postgresql.image.repository=mirror.gcr.io/library/postgres',
  '--set',
  'redis.image.repository=mirror.gcr.io/library/redis',
  '--set',
  'api.service.type=NodePort',
  '--set',
  `api.service.nodePort=${String(apiNodePort)}`,
  '--set',
  `api.publicOrigin=${serverOrigin(options.port)}`,
  // RFC 8252 loopback redirect: the browser that finishes an OAuth Connection
  // is on this machine, and the API accepts http here only on the local server.
  '--set',
  `api.connectionOauthRedirectUri=${serverOrigin(options.port)}/v1/connections/oauth/callback`,
  // The key Secret `prepareConnectionKeys` keeps, so writes are enabled. The
  // chart mounts its file; key material never enters Helm values.
  '--set',
  `connections.existingSecret=${connectionKeysSecretName}`,
  ...(options.modelGateway
    ? [
        '--set',
        'modelGateway.enabled=true',
        '--set',
        `modelGateway.modelConfig.existingSecret=${modelConfigSecretName}`,
        '--set',
        `controller.model.ca.existingSecret=${modelGatewayTlsSecretName}`,
        ...(options.modelGateway.address === undefined
          ? []
          : [
              '--set',
              `controller.model.baseUrl=${modelGatewayOrigin(options.modelGateway.address)}`,
              '--set',
              `modelGateway.tls.ipAddresses[0]=${options.modelGateway.address}`,
              // The escaped dot makes `malm.io/gateway-address` one Helm key. It
              // changes the pod template, so the gateway restarts and its init
              // container copies the reissued certificate.
              '--set',
              `modelGateway.podAnnotations.malm\\.io/gateway-address=${options.modelGateway.address}`,
            ]),
        ...(options.modelGateway.configRevision === undefined
          ? []
          : [
              '--set',
              `modelGateway.podAnnotations.malm\\.io/model-config-revision=${options.modelGateway.configRevision}`,
            ]),
      ]
    : []),
  // Every local server sets this, with or without a plan: it allows a Claude plan token
  // in a Secret and the loopback OAuth redirect above. Malm Cloud never does.
  '--set',
  'api.localPlanSecrets=true',
  // No models until the controller is on; `localControllerValues` names them.
  '--set-json',
  'api.executionModels=[]',
];

export const installChart = async (
  run: typeof runProcess,
  options: {
    source: string;
    port: number;
    tag: string;
    /** `upgrade` is the second phase, after the gateway Service address is known. */
    phase?: 'replace' | 'upgrade';
    modelGateway?: ModelGatewayChartValues;
    controllerValues?: string[];
  },
): Promise<void> => {
  const values = [...chartValues(options), ...(options.controllerValues ?? [])];
  // The VM behind Docker shares only $HOME, so a package or --source chart is staged under the state directory.
  const chart = join(serverDirectory(), 'chart');
  await rm(chart, { recursive: true, force: true });
  await cp(join(options.source, 'charts/malm'), chart, { recursive: true });
  const command =
    options.phase === 'replace'
      ? ['install', '--replace']
      : options.phase === 'upgrade'
        ? ['upgrade']
        : ['upgrade', '--install'];
  required(
    await run([
      'docker',
      'run',
      '--rm',
      '--network',
      network,
      '--volume',
      `${serverKubeconfigPath()}:${kubeconfigMount}:ro`,
      '--volume',
      `${chart}:/chart:ro`,
      helmImage,
      ...command,
      serverRelease,
      '/chart',
      '--namespace',
      serverNamespace,
      ...(options.phase === 'upgrade' ? [] : ['--create-namespace']),
      '--kubeconfig',
      kubeconfigMount,
      '--kube-context',
      serverContext,
      ...values,
      '--wait',
      '--wait-for-jobs',
      '--timeout',
      '10m',
    ]),
    'INSTALL_FAILED',
    'Installing the Malm chart failed.',
    'See the reported stderr lines, fix the reported resource, then run malm server up again. The cluster was left running.',
  );
};
