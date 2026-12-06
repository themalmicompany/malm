import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { required, serverError } from './failures.ts';
import { k3sImage } from './images.ts';
import type { runProcess } from './process.ts';

const enabledPath = '/sys/module/apparmor/parameters/enabled';
const profilesPath = '/sys/kernel/security/apparmor/profiles';
const profile = 'malm-kubernetes-trial-v1';
const defaultProfile = 'cri-containerd.apparmor.d';
const profileDirectory = 'infra/kubernetes/trials';

export const buildApparmorNodeImage = async (run: typeof runProcess, source: string) => {
  const image = 'malm-local/k3s:apparmor';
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

export const detectTrialApparmor = async (
  run: typeof runProcess,
  nodes: readonly [string, ...string[]],
  source: string,
): Promise<'required' | 'local-unavailable'> => {
  const results = await Promise.all(
    nodes.map(async (node) => {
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
          profiles.includes(`${defaultProfile} (enforce)`)
        ) {
          const parser = await run(['docker', 'exec', node, '/sbin/apparmor_parser', '--version']);
          if (parser.code === 0) {
            return 'loaded';
          }
        }
      }
      return 'unverified';
    }),
  );
  if (results.every((result) => result === 'loaded')) {
    return 'required';
  }
  if (results.every((result) => result === 'unavailable')) {
    return 'local-unavailable';
  }
  const unverified = nodes.filter((_, index) => results[index] !== 'loaded');
  const directory = `${source}/${profileDirectory}`.replaceAll("'", "'\"'\"'");
  throw serverError(
    'APPARMOR_FALLBACK_REFUSED',
    `Could not verify enforcing ${profile} and ${defaultProfile} AppArmor profiles and a working parser on: ${unverified.join(', ')}.`,
    `On the Docker host, run sudo apparmor_parser --skip-cache --replace '${directory}/${profile}'. If ${defaultProfile} is absent, load it with sudo apparmor_parser --skip-cache --add '${directory}/${defaultProfile}'. If a cluster was created with stock k3s, back up its data before recreating it with malm server down and malm server up. To start fresh without trials, omit provider keys and skip the key prompt.`,
  );
};
