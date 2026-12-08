import { describe, expect, test, vi } from 'vitest';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { apiBuildImage, helmImage, k3dImage } from '../../apps/cli/src/server/images.ts';

import {
  useServerEnvironment,
  registryId,
  registrySnapshotFormat,
  imageId,
  absentContainer,
  runner,
  defaultRespond,
  source,
} from './server.fixture.ts';

const boundary = vi.hoisted(() => ({
  remove: vi.fn(),
  list: vi.fn<() => Promise<string[]>>(() => Promise.resolve([])),
}));
vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: boundary.list,
}));

useServerEnvironment();

type Reply = { code?: number; stdout?: string; stderr?: string };

// A fake Docker host that starts empty and remembers what `up` created and how often it built the API image.
const rebuildingHost = () => {
  const ids = [`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`];
  const host = { apiBuilds: 0, cluster: false, registry: false };

  const imageReply = (argv: string[]): Reply =>
    argv.at(-1) === apiBuildImage
      ? { stdout: `${ids[host.apiBuilds - 1] ?? imageId}\n` }
      : defaultRespond(argv);

  const clusterReply = (argv: string[]): Reply => {
    if (argv[3]?.startsWith('{{.State.Status}}')) {
      return host.cluster ? { stdout: 'running' } : absentContainer(argv);
    }
    return { stdout: host.cluster ? 'malm-cli' : '<no value>' };
  };

  const registryReply = (argv: string[]): Reply => {
    const stdout = argv[3] === '{{.Id}}' ? registryId : 'running';
    return host.registry ? { stdout } : absentContainer(argv);
  };

  const inspectReply = (argv: string[]): Reply | undefined => {
    const name = argv.at(-1);
    if (name === 'k3d-malm-server-0') {
      return clusterReply(argv);
    }
    return name === 'k3d-malm-registry' && argv[3] !== registrySnapshotFormat
      ? registryReply(argv)
      : undefined;
  };

  const createReply = (argv: string[]): Reply | undefined => {
    if (argv.includes(k3dImage) && argv.includes('cluster') && argv.includes('create')) {
      host.cluster = true;
      return {};
    }
    if (argv.includes(k3dImage) && argv.includes('registry') && argv.includes('create')) {
      host.registry = true;
      return {};
    }
    return undefined;
  };

  const isDocker = (argv: string[], ...words: string[]) =>
    argv[0] === 'docker' && words.every((word, index) => argv[index + 1] === word);

  const respond = (argv: string[], calls: string[][]): Reply => {
    if (isDocker(argv, 'build') && argv.includes(apiBuildImage)) {
      host.apiBuilds += 1;
      return {};
    }
    if (isDocker(argv, 'image', 'inspect')) {
      return imageReply(argv);
    }
    const inspected = isDocker(argv, 'inspect') ? inspectReply(argv) : undefined;
    return inspected ?? createReply(argv) ?? defaultRespond(argv, calls);
  };

  return { host, respond };
};

describe('server up', () => {
  test('passes a different content tag when the build output changes', async () => {
    const { host, respond } = rebuildingHost();
    const { calls, run } = runner(respond);
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });
    expect(host.apiBuilds).toBe(2);
    const tags = calls
      .filter((argv) => argv.includes(helmImage))
      .flatMap((argv) => argv.filter((argument) => argument.startsWith('image.tag=')));
    expect(tags).toStrictEqual([
      `image.tag=sha-${'a'.repeat(12)}`,
      `image.tag=sha-${'b'.repeat(12)}`,
    ]);
  });
});
