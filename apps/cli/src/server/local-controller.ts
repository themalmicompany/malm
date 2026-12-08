import { isIPv4 } from 'node:net';
import { serverError } from './failures.ts';
import { localRegistryAddress, registryCaSecretName, registryPushSecretName } from './pki.ts';
import type { ServerState } from './server.schema.ts';

export const modelKeyRecoveryHint =
  'Export ANTHROPIC_API_KEY, OPENAI_API_KEY or DEEPSEEK_API_KEY (or enter one at the prompt), or pass --claude-plan to run on a Claude plan, then run malm server up again.';

export const modelKeyMissingWarning = `MODEL_KEY_MISSING: No provider key, so the model gateway and trial controller stay off. ${modelKeyRecoveryHint}`;

export const trialAddress = (code: number, stdout: string, label: string): string => {
  const address = stdout.trim();
  if (code !== 0 || !isIPv4(address)) {
    throw serverError(
      'LOCAL_TRIAL_ADDRESS_INVALID',
      `Could not read a valid IPv4 address for ${label}.`,
      'Check the k3d network and local Services, then run malm server up again.',
    );
  }
  return address;
};

export const preparationDnsCidrs = (code: number, stdout: string): string[] => {
  const addresses = [...new Set(stdout.trim().split(/\s+/u))].sort();
  if (code !== 0 || addresses.length > 16 || addresses.some((address) => !isIPv4(address))) {
    throw serverError(
      'LOCAL_TRIAL_ADDRESS_INVALID',
      'Could not read the ready IPv4 endpoints of the local kube-dns Service.',
      'Check CoreDNS, then run malm server up again.',
    );
  }
  return addresses.map((address) => `${address}/32`);
};

/** The preparation builder image, and the preparation pods once CoreDNS endpoints are known. */
const preparationValues = (
  builder: string | undefined,
  addresses: { server: string; preparationDns?: string[] },
): string[] => {
  if (!builder) {
    return [];
  }
  if (!addresses.preparationDns) {
    return [`preparation.builder.image=${builder}`];
  }
  return [
    `preparation.builder.image=${builder}`,
    'preparation.pods.enabled=true',
    `preparation.networkPolicy.apiServerEndpoints[0].cidr=${addresses.server}/32`,
    'preparation.networkPolicy.apiServerEndpoints[0].port=6443',
    ...addresses.preparationDns.flatMap((cidr, index) => [
      `preparation.networkPolicy.dnsEndpoints[${String(index)}].cidr=${cidr}`,
      `preparation.networkPolicy.dnsEndpoints[${String(index)}].port=53`,
    ]),
  ];
};

export const localControllerValues = (options: {
  images: ServerState['controller_images'];
  gatewayAddress: string | undefined;
  /** The models the gateway serves; the API tells preview and submit about them. */
  models: readonly string[];
  /** The models a provider key serves; a Claude plan adds none, so reviews and analysis cannot use it. */
  reviewModels: readonly string[];
  controller?: {
    id: string;
    apparmor: NonNullable<ServerState['trial_apparmor']>;
    addresses: {
      server: string;
      agent: string;
      preparationAgent: string;
      registry: string;
      api: string;
      preparationDns?: string[];
    };
  };
}): { values: string[]; warning?: string } => {
  const { images, gatewayAddress, models, reviewModels, controller } = options;
  if (!gatewayAddress) {
    return { values: [], warning: modelKeyMissingWarning };
  }
  if (!images) {
    return {
      values: [],
      warning:
        'Controller images are missing, so the trial controller stays off. Run malm server up to build and push them.',
    };
  }
  if (!controller) {
    return {
      values: [],
      warning: 'AppArmor detection is unavailable, so the trial controller stays off.',
    };
  }
  const { id, apparmor, addresses } = controller;
  const digestSeparator = images.controller.indexOf('@');
  return {
    values: [
      'controller.enabled=true',
      'controller.localInstall=true',
      'controller.admissionEnabled=true',
      `controller.trialApparmor=${apparmor}`,
      `controller.id=${id}`,
      `controller.image.repository=${images.controller.slice(0, digestSeparator)}`,
      `controller.image.digest=${images.controller.slice(digestSeparator + 1)}`,
      `controller.computeImage=${images.compute}`,
      `controller.runtimeSha256=${images.runtime_sha256}`,
      ...preparationValues(images.builder, addresses),
      `controller.registry.endpoint=https://${localRegistryAddress}`,
      `controller.registry.caSecret.name=${registryCaSecretName}`,
      `controller.registry.clientSecret.name=${registryPushSecretName}`,
      `controller.networkPolicy.apiServerEndpoints[0].cidr=${addresses.server}/32`,
      'controller.networkPolicy.apiServerEndpoints[0].port=6443',
      ...[
        addresses.server,
        addresses.agent,
        addresses.preparationAgent,
        addresses.registry,
        addresses.api,
        gatewayAddress,
      ].map((address, index) => `controller.protectedAddresses[${String(index)}]=${address}`),
      'controller.nodeProxyAccess.enabled=true',
      'trials.storageClass.create=true',
    ]
      .flatMap((value) => ['--set', value])
      .concat([
        '--set-json',
        `api.executionModels=${JSON.stringify(models)}`,
        '--set-json',
        `api.reviewModels=${JSON.stringify(reviewModels)}`,
      ]),
  };
};
