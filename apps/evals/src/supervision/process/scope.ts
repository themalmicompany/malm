import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import { workerScopeSchema } from '@malm/eval-contracts';
import { readJournal } from '../journal.ts';
import { processStillRunning } from '../../runtime/linux-process.ts';
import type { supervisorIdentitySchema } from '@malm/eval-contracts';
import { unitSchema, managerScopeSchema } from './process.schema.ts';
import { errorCode, exitCode } from '@malm/os-compat';
const execute = promisify(execFile);
// Allow interrupted capture (20s), handoff (5s), Harbor cleanup (~18s) and persistence.
export const NATIVE_STOP_GRACE_MS = 90_000;
const observed = new Map<string, string>();
const stops = new Map<string, Promise<void>>();
const environment = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/var/lib/malm',
  MALM_HOME: '/var/lib/malm',
};
export const executionUnit = (id: string, epoch: number, phase: 'prepare' | 'task') => {
  workerScopeSchema.shape.execution_id.parse(id);
  workerScopeSchema.shape.owner_epoch.parse(epoch);
  return unitSchema.parse(`malm-${phase}-${id}-${String(epoch)}.scope`);
};
export const inspectScope = async (unit: string) => {
  unitSchema.parse(unit);
  const result = await execute(
    'systemctl',
    ['show', unit, '--property=LoadState', '--property=ActiveState', '--property=ControlGroup'],
    { timeout: 5000, env: environment },
  ).catch(() => {
    throw new Error('Worker scope manager is unavailable.');
  });
  const state = managerScopeSchema.parse(
    Object.fromEntries(
      result.stdout
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    ),
  );
  if (state.ControlGroup && !state.ControlGroup.endsWith(`/${unit}`)) {
    throw new Error('Worker scope identity differs.');
  }
  if (state.LoadState === 'loaded') {
    if (state.ControlGroup || !observed.has(unit)) {
      observed.set(unit, state.ControlGroup);
    }
  }
  return state;
};
export const scopeStopped = async (unit: string) => {
  const state = await inspectScope(unit);
  if (state.LoadState === 'not-found' && !observed.has(unit)) {
    return false;
  }
  if (state.LoadState === 'loaded' && !['inactive', 'failed'].includes(state.ActiveState)) {
    return false;
  }
  const group = state.ControlGroup || observed.get(unit);
  if (!group) {
    return true;
  }
  try {
    return /^populated 0$/mu.test(await readFile(`/sys/fs/cgroup${group}/cgroup.events`, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return true;
    }
    throw new Error('Worker scope population is unknown.', { cause: error });
  }
};
export const signalIdentity = async (
  identity: z.infer<typeof supervisorIdentitySchema>,
  unit = '',
) => {
  if (!(await processStillRunning(identity))) {
    return;
  }
  await execute(
    'python3',
    [
      '-c',
      `import os,signal,sys,pathlib
pid=int(sys.argv[1]);start=sys.argv[2];boot=sys.argv[3];unit=sys.argv[4]
def matches():
 try:
  text=pathlib.Path(f'/proc/{pid}/stat').read_text()
  return pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()==boot and text[text.rfind(')')+2:].split()[19]==start and (not unit or any(unit in line.split('/') for line in pathlib.Path(f'/proc/{pid}/cgroup').read_text().splitlines()))
 except FileNotFoundError:return False
if matches():
 try:
  fd=os.pidfd_open(pid)
  try:
   if matches():signal.pidfd_send_signal(fd,signal.SIGTERM)
  finally:os.close(fd)
 except ProcessLookupError:pass`,
      String(identity.pid),
      identity.start_ticks,
      identity.boot_id,
      unit,
    ],
    { timeout: 5000, env: environment },
  ).catch(() => {
    throw new Error('Worker process identity could not be signalled.');
  });
};
export const stopScope = (unit: string, gracefulJournal?: string) => {
  const existing = stops.get(unit);
  if (existing) {
    return existing;
  }
  const stopped = (async () => {
    if (await scopeStopped(unit)) {
      return;
    }
    if ((await inspectScope(unit)).LoadState !== 'loaded') {
      throw new Error('Worker scope has not been observed.');
    }
    if (gracefulJournal) {
      const journal = await readJournal(gracefulJournal).catch(() => null);
      if (
        journal &&
        unit.includes(`-${journal.execution_id}-${String(journal.owner_epoch)}.scope`)
      ) {
        await signalIdentity(journal.process, unit);
        const until = Date.now() + NATIVE_STOP_GRACE_MS;
        while (Date.now() < until) {
          if (await scopeStopped(unit)) {
            return;
          }
          await delay(100);
        }
      }
      await execute('systemctl', ['kill', '--kill-whom=all', '--signal=SIGKILL', unit], {
        timeout: 5000,
        env: environment,
      }).catch(async () => {
        if (!(await scopeStopped(unit))) {
          throw new Error('Worker scope could not be killed.');
        }
      });
    }
    await execute('systemctl', ['stop', unit], { timeout: 20000, env: environment }).catch(
      async () => {
        if (!(await scopeStopped(unit))) {
          throw new Error('Worker scope could not be stopped.');
        }
      },
    );
    if (!(await scopeStopped(unit))) {
      throw new Error('Worker scope remains active.');
    }
  })();
  stops.set(unit, stopped);
  void stopped.finally(() => stops.delete(unit)).catch(() => {});
  return stopped;
};
export const scopeObserved = (unit: string) => observed.has(unit);

export const taskUnitAbsent = async (unit: string) => {
  try {
    await execute(
      'busctl',
      [
        'call',
        'org.freedesktop.systemd1',
        '/org/freedesktop/systemd1',
        'org.freedesktop.systemd1.Manager',
        'GetUnit',
        's',
        unit,
      ],
      {
        timeout: 5000,
        maxBuffer: 4096,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      },
    );
  } catch (error) {
    if (
      error instanceof Error &&
      exitCode(error) === 1 &&
      'stderr' in error &&
      error.stderr === `Call failed: Unit ${unit} not loaded.\n`
    ) {
      return;
    }
    throw error;
  }
  throw new Error('Task entry authority or release identity is uncertain; preserve ownership.');
};
