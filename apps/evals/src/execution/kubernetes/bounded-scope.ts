import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '@malm/contracts';
import { controllerComputeWorkspace } from '@malm/eval-contracts';

export const boundedRuntimeScope = async (compute = false) => {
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
  const validPids = compute
    ? bounds.pids_max === 'max' || /^[1-9][0-9]*$/u.test(bounds.pids_max)
    : bounds.pids_max === '192';
  if (
    bounds.memory_max !== '805306368' ||
    bounds.swap_max !== '0' ||
    !validPids ||
    !quota ||
    !period ||
    quota * 2 !== period
  ) {
    throw new Error('Kubernetes runtime child scope differs from its admitted profile.');
  }
  return { cgroup, bounds };
};

export const computeGreeting = async (module: string) => {
  const podUid = process.env['MALM_RUNTIME_POD_UID'];
  if (!podUid || !/^[0-9a-f-]{36}$/u.test(podUid) || process.getuid?.() !== 2000) {
    throw new Error('Compute runtime requires its Kubernetes pod identity.');
  }
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n');
  if (!mounts.some((mount) => mount.split(' ')[4] === controllerComputeWorkspace)) {
    throw new Error('Compute runtime requires its mounted workspace.');
  }
  const scope = await boundedRuntimeScope(true);
  const release = sha256(await readFile(new URL('../build-manifest.json', module)));
  process.stdout.write('ready ' + podUid + ' ' + release + '\n');
  return { ...scope, release };
};
