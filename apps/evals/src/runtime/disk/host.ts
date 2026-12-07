import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '@malm/contracts';
import { scratchIntentSchema } from '@malm/eval-contracts';
import { command } from '../../preparation/docker/resources/manager.ts';
import { OwnedContainerError } from '../../preparation/docker/containers/containers.schema.ts';
import {
  scratchUnitSchema,
  scratchMountReplySchema,
  loopDevicesSchema,
} from '../../preparation/docker/build/scratch/scratch.schema.ts';
import { errorCode, exitCode } from '@malm/os-compat';
const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');
declare const MALM_KERNEL_DISK_HELPER_URL: string;
export const diskCommand = (image: string, mountpoint: string, filesystem = 'fuse.ext4') =>
  filesystem === 'ext4'
    ? [
        process.execPath,
        ...(typeof MALM_KERNEL_DISK_HELPER_URL === 'undefined'
          ? ['--experimental-strip-types']
          : []),
        fileURLToPath(
          new URL(
            typeof MALM_KERNEL_DISK_HELPER_URL === 'undefined'
              ? './kernel-main.ts'
              : MALM_KERNEL_DISK_HELPER_URL,
            import.meta.url,
          ),
        ),
        dirname(image),
      ]
    : [
        '/usr/bin/fuse2fs',
        image,
        mountpoint,
        '-f',
        '-o',
        'rw,allow_other,default_permissions,nosuid,nodev,fakeroot',
      ];
export const readDiskUnit = async (unit: string) => {
  scratchIntentSchema.shape.unit.parse(unit);
  const { stdout } = await command('systemctl', [
    'show',
    unit,
    '--property=LoadState,ActiveState,Description,InvocationID,MainPID,ControlGroup,MemoryMax,MemorySwapMax,TasksMax,NoNewPrivileges,CapabilityBoundingSet,Type,Restart',
  ]);
  return scratchUnitSchema.parse(
    Object.fromEntries(
      stdout
        .trim()
        .split('\n')
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    ),
  );
};
export const readDiskMount = async (target: string) => {
  try {
    const { stdout } = await command('findmnt', [
      '--json',
      '--mountpoint',
      target,
      '--output',
      'TARGET,SOURCE,FSTYPE,OPTIONS,ID',
    ]);
    const found = scratchMountReplySchema.parse(parseJson(stdout));
    const mount = found.filesystems[0];
    if (mount?.fstype === 'ext4') {
      if (!/^\/dev\/loop[0-9]+$/u.test(mount.source)) {
        throw held();
      }
      const loop = `/sys/block/${mount.source.slice(5)}/loop`;
      for (const [name, value] of [
        ['offset', '0'],
        ['sizelimit', '0'],
        ['autoclear', '1'],
      ] as const) {
        if ((await readFile(`${loop}/${name}`, 'utf8')).trim() !== value) {
          throw held();
        }
      }
      return { ...mount, source: (await readFile(`${loop}/backing_file`, 'utf8')).trim() };
    }
    return mount ?? null;
  } catch (error) {
    if (
      error instanceof Error &&
      exitCode(error) === 1 &&
      'stdout' in error &&
      !String(error.stdout).trim()
    ) {
      return null;
    }
    throw error;
  }
};

export const assertDiskDetached = async (image: string) => {
  // Autoclear is asynchronous. Never detach an unrelated or reused loop device.
  for (let attempt = 0; attempt < 40; attempt++) {
    const { stdout } = await command('/usr/sbin/losetup', [
      '--list',
      '--json',
      '--associated',
      image,
      '--output',
      'NAME,BACK-FILE',
    ]);
    if (loopDevicesSchema.parse(parseJson(stdout)).loopdevices.length === 0) {
      return;
    }
    await delay(25);
  }
  throw held();
};

export const assertDiskHelperStopped = async (
  unit: string,
  attempts: number,
  held: () => Error,
) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const state = await readDiskUnit(unit);
    if (state.ActiveState === 'deactivating') {
      await delay(25);
      continue;
    }
    if (!['inactive', 'failed'].includes(state.ActiveState) || state.MainPID !== '0') {
      throw held();
    }
    if (state.ControlGroup) {
      try {
        if (
          !/^populated 0$/mu.test(
            await readFile(`/sys/fs/cgroup${state.ControlGroup}/cgroup.events`, 'utf8'),
          )
        ) {
          throw held();
        }
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          throw error;
        }
      }
    }
    return;
  }
  throw held();
};
