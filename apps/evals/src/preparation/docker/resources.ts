import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOptionsSchema } from '../prepare.schema.ts';
import type { PreparationOptions } from '../prepare.schema.ts';
import { syncDirectory } from '../../storage/io/atomic-file.ts';
import { preparationSliceName, preparationSliceDescription } from './scope.ts';
import {
  command,
  bootId,
  rootOnly,
  readUnit,
  validateUnit,
  preparationUnitLoaded,
} from './resources/manager.ts';
import { processIdentity } from '../../runtime/linux-process.ts';
import {
  resourceDirectory,
  privateResourceDirectory,
  sealResourceFile,
  readResourceFile,
  optionalResourceFile,
} from './resource-files.ts';
import {
  preparationResourceIntentSchema,
  preparationResourceActiveSchema,
  preparationResourceCreateIssuedSchema,
  preparationResourceStoppedSchema,
  preparationResourceStopIntentSchema,
} from './resources.schema.ts';

export const createPreparationSlice = async (input: PreparationOptions) => {
  rootOnly();
  const preparation = preparationOptionsSchema.parse(input),
    directory = resourceDirectory(preparation);
  await privateResourceDirectory(dirname(directory));
  await mkdir(directory, { mode: 0o700 });
  await syncDirectory(dirname(directory));
  const unit = preparationSliceName(preparation.owner),
    controller = await processIdentity();
  const intent = await sealResourceFile(
    join(directory, 'intent.json'),
    preparationResourceIntentSchema,
    {
      schema_version: 1,
      preparation,
      unit,
      controller,
    },
  );
  if (await preparationUnitLoaded(unit)) {
    throw new Error('Preparation resource unit already exists; creation is forbidden.');
  }
  await sealResourceFile(
    join(directory, 'create-issued.json'),
    preparationResourceCreateIssuedSchema,
    {
      schema_version: 1,
      protocol: 'prepare_slice_create_v2',
      intent_sha256: intent.sha256,
      boot_id: controller.boot_id,
      unit_absent_before: true,
      issued_at: new Date().toISOString(),
    },
  );
  await command('busctl', [
    'call',
    'org.freedesktop.systemd1',
    '/org/freedesktop/systemd1',
    'org.freedesktop.systemd1.Manager',
    'StartTransientUnit',
    'ssa(sv)a(sa(sv))',
    unit,
    'fail',
    '5',
    'Description',
    's',
    preparationSliceDescription(preparation),
    'MemoryMax',
    't',
    String(preparation.resources.memory_mib * 1024 ** 2),
    'MemorySwapMax',
    't',
    '0',
    'CPUQuotaPerSecUSec',
    't',
    String(preparation.resources.cpu_millis * 1000),
    'TasksMax',
    't',
    String(preparation.resources.pids),
    '0',
  ]);
  const state = await validateUnit(preparation);
  await sealResourceFile(join(directory, 'active.json'), preparationResourceActiveSchema, {
    schema_version: 1,
    intent_sha256: intent.sha256,
    unit,
    boot_id: controller.boot_id,
    active_enter_usec: state.ActiveEnterTimestampMonotonic,
    cgroup_inode: (
      await stat(`/sys/fs/cgroup${state.ControlGroup}`, { bigint: true })
    ).ino.toString(),
    cgroup: state.ControlGroup,
  });
  return observePreparationSlice(preparation);
};

const resourceFacts = async (input: PreparationOptions) => {
  rootOnly();
  const preparation = preparationOptionsSchema.parse(input),
    directory = resourceDirectory(preparation);
  await privateResourceDirectory(directory);
  const intent = await readResourceFile(
    join(directory, 'intent.json'),
    preparationResourceIntentSchema,
  );
  const active = await readResourceFile(
    join(directory, 'active.json'),
    preparationResourceActiveSchema,
  );
  if (
    intent.value.unit !== preparationSliceName(preparation.owner) ||
    canonicalJson(toJsonValue(intent.value.preparation)).hash !==
      canonicalJson(toJsonValue(preparation)).hash ||
    active.value.intent_sha256 !== intent.sha256 ||
    active.value.boot_id !== (await bootId()) ||
    active.value.unit !== intent.value.unit
  ) {
    throw new Error('Preparation resource ownership changed.');
  }
  return { preparation, active };
};

export const observePreparationSlice = async (input: PreparationOptions) => {
  const { preparation, active } = await resourceFacts(input);
  const state = await validateUnit(preparation);
  if (
    state.ActiveEnterTimestampMonotonic !== active.value.active_enter_usec ||
    state.ControlGroup !== active.value.cgroup ||
    (await stat(`/sys/fs/cgroup${state.ControlGroup}`, { bigint: true })).ino.toString() !==
      active.value.cgroup_inode
  ) {
    throw new Error('Preparation resource unit was reused.');
  }
  const group = `/sys/fs/cgroup${state.ControlGroup}`;
  const [memory, swap, cpu, pids, events] = await Promise.all(
    ['memory.max', 'memory.swap.max', 'cpu.max', 'pids.max', 'cgroup.events'].map((file) =>
      readFile(join(group, file), 'utf8'),
    ),
  );
  const pair = cpu?.trim().split(' ');
  if (
    memory?.trim() !== state.MemoryMax ||
    swap?.trim() !== '0' ||
    pids?.trim() !== state.TasksMax ||
    pair?.length !== 2 ||
    !pair.every((value) => /^[0-9]+$/u.test(value)) ||
    BigInt(pair[0] ?? '') * 1000n !==
      BigInt(preparation.resources.cpu_millis) * BigInt(pair[1] ?? '') ||
    !/^populated [01]$/mu.test(events ?? '')
  ) {
    throw new Error('Preparation kernel resource limits are unavailable or different.');
  }
  const current = await readUnit(active.value.unit);
  if (
    current.ActiveEnterTimestampMonotonic !== state.ActiveEnterTimestampMonotonic ||
    current.ControlGroup !== state.ControlGroup ||
    current.ActiveState !== 'active'
  ) {
    throw new Error('Preparation resource observation changed.');
  }
  return {
    active: active.value,
    active_sha256: active.sha256,
    populated: /^populated 1$/mu.test(events ?? ''),
  };
};

export const closePreparationSlice = async (input: PreparationOptions) => {
  const { preparation, active } = await resourceFacts(input),
    directory = resourceDirectory(preparation);
  const basis = {
    schema_version: 1 as const,
    active_sha256: active.sha256,
    unit: active.value.unit,
    boot_id: active.value.boot_id,
    active_enter_usec: active.value.active_enter_usec,
    cgroup_inode: active.value.cgroup_inode,
    empty_before_stop: true as const,
  };
  let stopIntent = await optionalResourceFile(
    join(directory, 'stop-intent.json'),
    preparationResourceStopIntentSchema,
  );
  if (!stopIntent) {
    if ((await observePreparationSlice(preparation)).populated) {
      throw new Error('Preparation processes remain; resource ownership is held.');
    }
    stopIntent = await sealResourceFile(
      join(directory, 'stop-intent.json'),
      preparationResourceStopIntentSchema,
      { ...basis, observed_at: new Date().toISOString() },
    );
  }
  if (
    canonicalJson(toJsonValue({ ...basis, observed_at: stopIntent.value.observed_at })).hash !==
    stopIntent.sha256
  ) {
    throw new Error('Preparation stop intent changed.');
  }
  const stopped = await optionalResourceFile(
    join(directory, 'stopped.json'),
    preparationResourceStoppedSchema,
  );
  let state = await readUnit(active.value.unit);
  if (stopped) {
    if (
      stopped.sha256 !==
        canonicalJson(toJsonValue({ ...stopIntent.value, unit_stopped: true })).hash ||
      state.ActiveState !== 'inactive' ||
      state.ControlGroup ||
      (state.ActiveEnterTimestampMonotonic !== '0' &&
        state.ActiveEnterTimestampMonotonic !== active.value.active_enter_usec)
    ) {
      throw new Error('Preparation stop receipt or stopped resource changed.');
    }
    return stopped;
  }
  if (state.ActiveState === 'active') {
    if ((await observePreparationSlice(preparation)).populated) {
      throw new Error('Preparation processes remain; resource ownership is held.');
    }
    await command('systemctl', ['stop', active.value.unit]);
    state = await readUnit(active.value.unit);
  }
  if (
    state.ActiveState !== 'inactive' ||
    state.ControlGroup ||
    (state.ActiveEnterTimestampMonotonic !== '0' &&
      state.ActiveEnterTimestampMonotonic !== active.value.active_enter_usec)
  ) {
    throw new Error('Preparation resource stop is uncertain.');
  }
  return sealResourceFile(join(directory, 'stopped.json'), preparationResourceStoppedSchema, {
    ...stopIntent.value,
    unit_stopped: true,
  });
};
