import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { exitCode } from '@malm/os-compat';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { preparationSliceName, preparationSliceDescription } from '../scope.ts';
import {
  preparationResourceIntentSchema,
  preparationSliceStateSchema,
} from '../resources.schema.ts';

const execute = promisify(execFile);
export const command = (file: string, args: string[]) =>
  execute(file, args, {
    timeout: 5000,
    maxBuffer: 65536,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
  });
export const bootId = async () =>
  (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
export const rootOnly = () => {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) {
    throw new Error('Preparation resource control requires the dedicated Linux worker.');
  }
};
export const readUnit = async (unit: string) => {
  preparationResourceIntentSchema.shape.unit.parse(unit);
  const { stdout } = await command('systemctl', [
    'show',
    unit,
    '--property=LoadState,ActiveState,Description,ActiveEnterTimestampMonotonic,ControlGroup,MemoryMax,MemorySwapMax,CPUQuotaPerSecUSec,TasksMax',
  ]);
  return preparationSliceStateSchema.parse(
    Object.fromEntries(
      stdout
        .trim()
        .split('\n')
        .map((line) => {
          const split = line.indexOf('=');
          return [line.slice(0, split), line.slice(split + 1)];
        }),
    ),
  );
};
export const validateUnit = async (preparation: PreparationOptions) => {
  const unit = preparationSliceName(preparation.owner),
    state = await readUnit(unit);
  const { resources } = preparation;
  if (
    state.LoadState !== 'loaded' ||
    state.ActiveState !== 'active' ||
    state.Description !== preparationSliceDescription(preparation) ||
    !/^[1-9][0-9]*$/u.test(state.ActiveEnterTimestampMonotonic) ||
    state.ControlGroup !== `/${unit}` ||
    state.MemoryMax !== String(resources.memory_mib * 1024 ** 2) ||
    state.MemorySwapMax !== '0' ||
    state.TasksMax !== String(resources.pids)
  ) {
    throw new Error('Preparation resource unit does not match its frozen budget.');
  }
  return state;
};

export const preparationUnitLoaded = async (unit: string) => {
  preparationResourceIntentSchema.shape.unit.parse(unit);
  try {
    const result = await command('busctl', [
      'call',
      'org.freedesktop.systemd1',
      '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager',
      'GetUnit',
      's',
      unit,
    ]);
    if (!/^o "\/org\/freedesktop\/systemd1\/unit\/[A-Za-z0-9_]+"\n?$/u.test(result.stdout)) {
      throw new Error('Preparation unit observation is unknown.');
    }
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      exitCode(error) === 1 &&
      'stderr' in error &&
      error.stderr === `Call failed: Unit ${unit} not loaded.\n`
    ) {
      return false;
    }
    throw error;
  }
};
