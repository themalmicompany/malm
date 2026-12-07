import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { preparationOptionsSchema } from '../prepare.schema.ts';
import type { PreparationOptions } from '../prepare.schema.ts';
import { preparationSliceName } from './scope.ts';
import { bootId, rootOnly, readUnit, validateUnit } from './resources/manager.ts';
import { resourceDirectory, privateResourceDirectory, readResourceFile } from './resource-files.ts';
import {
  preparationResourceIntentSchema,
  preparationResourceActiveSchema,
} from './resources.schema.ts';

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
