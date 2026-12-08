import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '@malm/contracts';
import { errorCode } from '@malm/os-compat';
import { boundedRuntimeScope } from './bounded-scope.ts';

export const controllerChildServiceAccount = '/var/run/secrets/kubernetes.io/serviceaccount';

/** Environment a sealed child must never receive: controller, database, storage, cloud and connection secrets. */
export const secretEnvironment =
  /^CONTROLLER_|DATABASE|S3_|HCLOUD|KUBECONFIG|LINEAR_|CONNECTION_KEYS_FILE/u;

const unprivilegedChildUid = 2000;

/** True when the process is the sealed unprivileged child and its environment carries no secret. */
export const isCredentialFreeChild = (uid: number | undefined, names: readonly string[]) =>
  uid === unprivilegedChildUid && !names.some((name) => secretEnvironment.test(name));

/** Only the inspector and the online reviewer kinds differ from the offline child rule. */
export type ChildPodProfile = 'offline' | 'inspector' | 'online';

const inspectorMemoryMax = String(256 * 1024 ** 2);

/**
 * The inspector's own 256 MiB, 500 m and no-swap rule. `bounded-scope.ts` stays the
 * single owner of the offline/compute rules; this reads the same cgroup files
 * without relaxing that check. The pod-level pid limit (128) is verified by the
 * controller through configz; the container's private cgroup namespace shows `max`.
 */
const inspectorRuntimeScope = async () => {
  const group = (await readFile('/proc/self/cgroup', 'utf8')).trim().split('::')[1];
  if (!group) {
    throw new Error('Kubernetes runtime requires its bounded cgroup v2 scope.');
  }
  const cgroup = join('/sys/fs/cgroup', group);
  const bounds = {
    memory_max: (await readFile(join(cgroup, 'memory.max'), 'utf8')).trim(),
    swap_max: (await readFile(join(cgroup, 'memory.swap.max'), 'utf8')).trim(),
    pids_max: (await readFile(join(cgroup, 'pids.max'), 'utf8')).trim(),
    cpu_max: (await readFile(join(cgroup, 'cpu.max'), 'utf8')).trim(),
  };
  const [quota, period] = bounds.cpu_max.split(' ').map(Number);
  if (
    bounds.memory_max !== inspectorMemoryMax ||
    bounds.swap_max !== '0' ||
    (bounds.pids_max !== 'max' && !/^[1-9][0-9]*$/u.test(bounds.pids_max)) ||
    !quota ||
    !period ||
    quota * 2 !== period
  ) {
    throw new Error('Kubernetes runtime child scope differs from its admitted profile.');
  }
  return { cgroup, bounds };
};

/**
 * An online child proves its token is the one projected for its own per-child
 * ServiceAccount at the exact mount path: a regular file whose resolved target
 * stays inside that mount. There is no in-child absence check for online kinds;
 * the controller verifies the pod spec, RBAC scope and egress policy.
 */
export const assertProjectedToken = async (mount = controllerChildServiceAccount) => {
  const exact = join(mount, 'token');
  const token = await stat(exact).catch(() => {
    throw new Error('Online child pod requires its projected service-account token.');
  });
  if (!token.isFile()) {
    throw new Error('Online child pod requires its projected service-account token.');
  }
  const target = await realpath(exact).catch(() => {
    throw new Error('Online child pod requires its projected service-account token.');
  });
  // The mount path itself may cross a symlink (`/var/run` -> `/run`), so compare resolved paths.
  const resolvedMount = await realpath(mount).catch(() => {
    throw new Error('Online child pod requires its projected service-account token.');
  });
  if (!target.startsWith(resolvedMount + '/')) {
    throw new Error('Online child pod token escapes its projected mount.');
  }
};

/**
 * A pod child proves its exact cgroup rule, its credential posture and the exact
 * sealed release before it accepts the invocation. Offline kinds prove the absence
 * of a ServiceAccount token; online kinds prove their own projected token and no
 * `CONTROLLER_*` (or database, storage or cloud) environment, which a pod child
 * must never receive. The caller names every profile it will accept, so a fresh
 * and a recovering entry can share one sealed artifact.
 */
export const childPodGreeting = async (input: {
  module: string;
  uid: number | undefined;
  env: NodeJS.ProcessEnv;
  profiles?: ChildPodProfile[];
}) => {
  const profiles = input.profiles ?? ['offline'];
  const podUid = input.env['MALM_RUNTIME_POD_UID'];
  if (
    input.env['MALM_CHILD_POD'] !== '1' ||
    !podUid ||
    !/^[0-9a-f-]{36}$/u.test(podUid) ||
    input.uid !== unprivilegedChildUid
  ) {
    throw new Error('Child pod requires its Kubernetes pod identity.');
  }
  if (Object.keys(input.env).some((name) => secretEnvironment.test(name))) {
    throw new Error('Child pod must not receive controller, database or cloud credentials.');
  }
  let token = true;
  try {
    await lstat(controllerChildServiceAccount);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw error;
    }
    token = false;
  }
  let profile: ChildPodProfile;
  if (token) {
    if (!profiles.includes('online')) {
      throw new Error('Offline child pod must not receive a service-account token.');
    }
    await assertProjectedToken();
    profile = 'online';
  } else {
    if (!profiles.some((value) => value !== 'online')) {
      throw new Error('Online child pod requires its projected service-account token.');
    }
    profile = profiles.includes('inspector') ? 'inspector' : 'offline';
  }
  const scope =
    profile === 'inspector' ? await inspectorRuntimeScope() : await boundedRuntimeScope(true);
  const release = sha256(await readFile(new URL('../build-manifest.json', input.module)));
  return { profile, ...scope, release, greeting: 'ready ' + podUid + ' ' + release };
};
