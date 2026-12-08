import { createHash } from 'node:crypto';
import { kernelDisabled, trialApparmorWarning } from './apparmor.ts';
import {
  computeImageRepository,
  controllerImageRepository,
  preparationBuilderRepository,
} from './images.ts';
import { localRegistryAddress } from './pki.ts';

/** The fake nodes report AppArmor turned off, so keyed installs warn with this text. */
export const disabledApparmorWarning = trialApparmorWarning(kernelDisabled);

export const anthropicKey = 'sk-fake-anthropic-0000';
export const storedSigningKey = 'stored-signing-key-0123456789abcdef-xyz';
export const openaiKey = 'sk-fake-openai-1111';
export const deepseekKey = 'sk-fake-deepseek-2222';
export const clusterIp = '10.43.0.9';
export const apiIp = '10.43.0.8';
export const dockerAddresses: Record<string, string> = {
  'k3d-malm-server-0': '172.18.0.2',
  'k3d-malm-agent-0': '172.18.0.3',
  'k3d-malm-agent-1': '172.18.0.5',
  'k3d-malm-registry': '172.18.0.4',
};
export const dockerIpFormat = '{{(index .NetworkSettings.Networks "k3d-malm").IPAddress}}';
export const memory = 8 * 1024 ** 3;
export const registryId = 'c'.repeat(64);
export const imageId = `sha256:${'a'.repeat(64)}`;
export const contentTag = `sha-${'a'.repeat(12)}`;
export const pushDigest = `sha256:${'d'.repeat(64)}`;
export const builderContentImage = `${preparationBuilderRepository}:sha-${'1'.repeat(12)}`;
export const runtimeSha256 = 'f'.repeat(64);
export const catalog = JSON.stringify({
  schema_version: 1,
  platform: 'linux/arm64',
  recipe_sha256: '1'.repeat(64),
  images: [
    {
      kind: 'agent',
      installations: ['claude@2.1.308'],
      reference: `malm-eval-runtime:${'2'.repeat(64)}`,
      image_id: `sha256:${'3'.repeat(64)}`,
      image_bytes: 4096,
      unpacked_bytes: 4096,
      archive: {
        key: `runtime-images/objects/${'4'.repeat(64)}.tar.gz`,
        bytes: 42,
        sha256: '4'.repeat(64),
      },
    },
  ],
});
export const catalogSha256 = createHash('sha256').update(catalog).digest('hex');
export const keylessControllerImages = {
  controller: `${localRegistryAddress}/${controllerImageRepository}@${pushDigest}`,
  compute: `${localRegistryAddress}/${computeImageRepository}@${pushDigest}`,
  builder: `${localRegistryAddress}/${preparationBuilderRepository}@${pushDigest}`,
  runtime_sha256: runtimeSha256,
};
export const controllerImages = {
  ...keylessControllerImages,
  runtime_catalog_sha256: catalogSha256,
};
export const kubeconfig = [
  'apiVersion: v1',
  'clusters:',
  '- cluster:',
  '    certificate-authority-data: ZmFrZQ==',
  '    server: https://0.0.0.0:6445',
  '  name: k3d-malm',
  'contexts:',
  '- context:',
  '    cluster: k3d-malm',
  '    user: admin@k3d-malm',
  '  name: k3d-malm',
  'current-context: k3d-malm',
  'kind: Config',
  'users:',
  '- name: admin@k3d-malm',
  '  user:',
  '    client-certificate-data: ZmFrZQ==',
  '',
].join('\n');
