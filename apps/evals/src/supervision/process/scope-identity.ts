import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import type { z } from 'zod';
import type { scopedLaunchScopeSchema, supervisorIdentitySchema } from '@malm/eval-contracts';
import { processStillRunning } from '../../runtime/linux-process.ts';
import { unitSchema } from './process.schema.ts';
import { recoveryScopeSchema, recoveryCgroupSchema } from './recovery.schema.ts';
import { errorCode } from '@malm/os-compat';
export const scopedEntryGate = `import{readSync}from'node:fs';import{pathToFileURL}from'node:url';const b=Buffer.alloc(1);if(readSync(0,b,0,1,null)!==1||b[0]!==49)process.exit(125);await import(pathToFileURL(process.argv[1]).href);`;
export const scopedWorkerEnvironment = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/var/lib/malm',
  MALM_HOME: '/var/lib/malm',
  DOCKER_HOST: 'unix:///var/run/docker.sock',
};
const execute = promisify(execFile);
const held = () => new Error('Scoped launch generation changed; preserve its ownership.');
export const readRecoveryScope = async (unit: string) => {
  unitSchema.parse(unit);
  const result = await execute(
    'systemctl',
    ['show', unit, '--property=LoadState,ActiveState,ControlGroup,ActiveEnterTimestampMonotonic'],
    {
      timeout: 5000,
      maxBuffer: 16384,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    },
  );
  return recoveryScopeSchema.parse(
    Object.fromEntries(
      result.stdout
        .trim()
        .split('\n')
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    ),
  );
};
export const activeScopeIdentity = async (unit: string, cgroup: string) => {
  recoveryCgroupSchema.parse(cgroup);
  if (!cgroup.endsWith(`/${unit}`)) {
    throw held();
  }
  const before = await readRecoveryScope(unit),
    inode = (await stat(`/sys/fs/cgroup${cgroup}`, { bigint: true })).ino.toString();
  const after = await readRecoveryScope(unit);
  if (
    before.LoadState !== 'loaded' ||
    before.ActiveState !== 'active' ||
    before.ControlGroup !== cgroup ||
    !/^[1-9][0-9]*$/u.test(before.ActiveEnterTimestampMonotonic) ||
    after.ActiveState !== 'active' ||
    after.ControlGroup !== cgroup ||
    after.ActiveEnterTimestampMonotonic !== before.ActiveEnterTimestampMonotonic ||
    (await stat(`/sys/fs/cgroup${cgroup}`, { bigint: true })).ino.toString() !== inode
  ) {
    throw held();
  }
  return { cgroup, active_enter_usec: before.ActiveEnterTimestampMonotonic, cgroup_inode: inode };
};
export const assertLauncherScope = async (
  identity: z.infer<typeof supervisorIdentitySchema>,
  cgroup: string,
) => {
  if (!(await processStillRunning(identity))) {
    throw held();
  }
  const group = (await readFile(`/proc/${String(identity.pid)}/cgroup`, 'utf8')).trim();
  if (
    (group !== `0::${cgroup}` && !group.startsWith(`0::${cgroup}/`)) ||
    !(await processStillRunning(identity))
  ) {
    throw held();
  }
};
export const assertScopeGeneration = async (
  scope: z.infer<typeof scopedLaunchScopeSchema>,
  allowStopped = false,
) => {
  if (scope.boot_id !== (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()) {
    throw held();
  }
  const state = await readRecoveryScope(scope.unit);
  if (state.LoadState === 'loaded' && state.ActiveState === 'active') {
    const actual = await activeScopeIdentity(scope.unit, scope.cgroup);
    if (
      actual.active_enter_usec !== scope.active_enter_usec ||
      actual.cgroup_inode !== scope.cgroup_inode
    ) {
      throw held();
    }
    return;
  }
  if (
    !allowStopped ||
    !['inactive', 'failed'].includes(state.ActiveState) ||
    (state.ControlGroup && state.ControlGroup !== scope.cgroup) ||
    !['0', scope.active_enter_usec].includes(state.ActiveEnterTimestampMonotonic)
  ) {
    throw held();
  }
  try {
    const inode = (await stat(`/sys/fs/cgroup${scope.cgroup}`, { bigint: true })).ino.toString();
    const events = await readFile(`/sys/fs/cgroup${scope.cgroup}/cgroup.events`, 'utf8');
    if (inode !== scope.cgroup_inode || !/^populated 0$/mu.test(events)) {
      throw held();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
};
