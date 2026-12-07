import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { required, serverError } from './failures.ts';
import { k3sImage } from './images.ts';
import type { runProcess } from './process.ts';

const enabledPath = '/sys/module/apparmor/parameters/enabled';
const profilesPath = '/sys/kernel/security/apparmor/profiles';
const profile = 'malm-kubernetes-trial-v1';
const defaultProfile = 'cri-containerd.apparmor.d';
// Unconfined plus userns only, so it lists as (unconfined), not (enforce).
const builderProfile = 'malm-buildkit-userns-v1';
const profileDirectory = 'infra/kubernetes/trials';
const apparmorNodeImage = 'malm-local/k3s:apparmor';

export const buildApparmorNodeImage = async (run: typeof runProcess, source: string) => {
  const image = apparmorNodeImage;
  const dockerfile = 'infra/kubernetes/trials/local-k3s-apparmor.Dockerfile';
  const input = await readFile(join(source, dockerfile), 'utf8').catch(() => undefined);
  if (!input) {
    throw serverError(
      'SOURCE_NOT_FOUND',
      `The Malm source checkout is missing ${dockerfile}.`,
      'Update the Malm repository and retry with --source <checkout>.',
    );
  }
  required(
    await run(['docker', 'build', '--build-arg', `K3S_IMAGE=${k3sImage}`, '--tag', image, '-'], {
      input,
    }),
    'IMAGE_BUILD_FAILED',
    'The local AppArmor-capable k3s node image could not be built.',
    'Check Docker and retry malm server up.',
  );
  return image;
};

const inspectNode = async (run: typeof runProcess, node: string) => {
  const enabled = await run(['docker', 'exec', node, 'cat', enabledPath]);
  const value = enabled.stdout.trim();
  if (
    enabled.code === 1 &&
    value === '' &&
    [
      `cat: can't open '${enabledPath}': No such file or directory`,
      `cat: ${enabledPath}: No such file or directory`,
    ].includes(enabled.stderr.trim())
  ) {
    return 'unavailable';
  }
  if (enabled.code === 0 && value === 'N') {
    return 'unavailable';
  }
  if (enabled.code === 0 && value === 'Y') {
    const loaded = await run(['docker', 'exec', node, 'cat', profilesPath]);
    const profiles = loaded.stdout.split('\n');
    if (
      loaded.code === 0 &&
      profiles.includes(`${profile} (enforce)`) &&
      profiles.includes(`${defaultProfile} (enforce)`) &&
      profiles.includes(`${builderProfile} (unconfined)`)
    ) {
      const parser = await run(['docker', 'exec', node, '/sbin/apparmor_parser', '--version']);
      if (parser.code === 0) {
        return 'loaded';
      }
    }
    return 'enabled';
  }
  return 'unverified';
};

/**
 * Load the profiles into the host kernel. Docker mounts securityfs read-only even in the privileged
 * node, so the parser runs in a short-lived privileged container with securityfs bind-mounted
 * writable. `--replace` is idempotent.
 */
const loadProfiles = async (run: typeof runProcess, node: string, source: string) => {
  // Rebuild (cached) because a cluster created by an older Malm keeps the tag's old parser,
  // which cannot parse the builder profile's AppArmor 4 userns rule.
  const image = await buildApparmorNodeImage(run, source);
  for (const name of [profile, defaultProfile, builderProfile]) {
    const path = join(source, profileDirectory, name);
    const input = await readFile(path, 'utf8').catch(() => undefined);
    if (!input) {
      throw serverError(
        'SOURCE_NOT_FOUND',
        `The Malm source checkout is missing ${profileDirectory}/${name}.`,
        'Update the Malm repository and retry with --source <checkout>.',
      );
    }
    required(
      await run(
        [
          'docker',
          'run',
          '--rm',
          '-i',
          '--privileged',
          '--volume',
          '/sys/kernel/security:/sys/kernel/security',
          '--entrypoint',
          '/sbin/apparmor_parser',
          image,
          '--skip-cache',
          '--replace',
        ],
        { input },
      ),
      'APPARMOR_LOAD_FAILED',
      `Could not load the ${name} AppArmor profile for ${node}.`,
      'Check that the Docker host kernel allows AppArmor profile loading, then retry malm server up.',
    );
  }
};

export const detectTrialApparmor = async (
  run: typeof runProcess,
  nodes: readonly [string, ...string[]],
  source: string,
): Promise<'required' | 'local-unavailable'> => {
  // Sequential: every node shares one host kernel, so parallel loads would only race.
  const results: string[] = [];
  for (const node of nodes) {
    results.push(
      await (async () => {
        const first = await inspectNode(run, node);
        if (first !== 'enabled') {
          return first;
        }
        // Only a node with a working parser can load; a stock k3s node cannot and stays refused.
        const parser = await run(['docker', 'exec', node, '/sbin/apparmor_parser', '--version']);
        if (parser.code !== 0) {
          return 'unverified';
        }
        await loadProfiles(run, node, source);
        return (await inspectNode(run, node)) === 'loaded' ? 'loaded' : 'unverified';
      })(),
    );
  }
  if (results.every((result) => result === 'loaded')) {
    return 'required';
  }
  if (results.every((result) => result === 'unavailable')) {
    return 'local-unavailable';
  }
  const unverified = nodes.filter((_, index) => results[index] !== 'loaded');
  throw serverError(
    'APPARMOR_FALLBACK_REFUSED',
    `Could not verify enforcing ${profile} and ${defaultProfile}, loaded ${builderProfile} AppArmor profiles and a working parser on: ${unverified.join(', ')}.`,
    'Nodes cannot change their image or kernel mounts after creation, so a cluster created with the stock k3s image (no AppArmor parser or host kernel mount) cannot load the profiles in place. If that is the cause, malm server down then malm server up recreates it, and deletes its database and stored files: back them up first. Otherwise check the node AppArmor status named above.',
  );
};
