import { constants } from 'node:fs';
import { open, mkdir, chown, chmod, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { readOperation, unfenced } from '../../containers/journal.ts';
import { observePreparationSlice } from '../../resources.ts';
import { command } from '../../resources/manager.ts';
import { readBuilderSecurityProfile } from '../../../../runtime/container-security.ts';
import { sealResourceFile } from '../../resource-files.ts';
import { scratchIntentSchema, scratchIssuedSchema, scratchActiveSchema } from './scratch.schema.ts';
import {
  fileIdentity,
  scratchPaths,
  scratchUnit,
  readScratchUnit,
  scratchCommand,
  scratchDescription,
  scratchFacts,
  readScratchMount,
  verifyScratchImage,
  verifyScratchUnit,
  verifyScratchMount,
  scratchHeld,
} from './observe.ts';

export const createBuilderScratch = async (
  preparation: PreparationOptions,
  directory: string,
  bytes: number,
  signal?: AbortSignal,
) => {
  signal?.throwIfAborted();
  const filesystem =
    (await readBuilderSecurityProfile()) === 'apparmor-v1' ? ('ext4' as const) : undefined;
  await unfenced(preparation);
  const facts = await readOperation(preparation, directory),
    resource = await observePreparationSlice(preparation);
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 128 * 1024 ** 2 ||
    bytes > preparation.resources.disk_mib * 1024 ** 2 ||
    facts.intent.value.resource_sha256 !== resource.active_sha256
  ) {
    throw scratchHeld();
  }
  const paths = scratchPaths(directory),
    unit = scratchUnit(facts.intent.value.operation_id);
  const before = await readScratchUnit(unit);
  if (
    before.LoadState !== 'not-found' ||
    before.ActiveState !== 'inactive' ||
    before.ControlGroup
  ) {
    throw scratchHeld();
  }
  await mkdir(paths.mountpoint, { mode: 0o700 });
  const file = await open(
    paths.image,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.truncate(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  const intent = await sealResourceFile(
    join(directory, 'scratch-intent.json'),
    scratchIntentSchema,
    {
      schema_version: 1,
      container_intent_sha256: facts.intent.sha256,
      resource_sha256: resource.active_sha256,
      controller: facts.intent.value.controller,
      unit,
      bytes,
      ...(filesystem ? { filesystem } : {}),
      image: await fileIdentity(paths.image),
      mountpoint: await fileIdentity(paths.mountpoint),
    },
  );
  // Fixed-size filesystem bounds aggregate files; it never borrows the builder's RAM for storage.
  await command('fallocate', ['--length', String(bytes), paths.image]);
  await command('/usr/sbin/mkfs.ext4', ['-q', '-F', '-m', '0', '-E', 'nodiscard', paths.image]);
  signal?.throwIfAborted();
  await unfenced(preparation);
  await sealResourceFile(join(directory, 'scratch-issued.json'), scratchIssuedSchema, {
    intent_sha256: intent.sha256,
  });
  signal?.throwIfAborted();
  await unfenced(preparation);
  await command('systemd-run', [
    '--quiet',
    `--unit=${unit}`,
    `--slice=${resource.active.unit}`,
    `--property=Description=${scratchDescription(intent.sha256)}`,
    '--property=Type=exec',
    '--property=MemoryMax=128M',
    '--property=MemorySwapMax=0',
    '--property=TasksMax=16',
    '--property=NoNewPrivileges=yes',
    '--property=CapabilityBoundingSet=CAP_SYS_ADMIN',
    '--property=TimeoutStopSec=10s',
    '--property=Restart=no',
    // The local system manager ignores its transient NNP property; enforce it on exec.
    '/usr/bin/setpriv',
    '--no-new-privs',
    ...scratchCommand(directory, filesystem),
  ]);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const observed = await scratchFacts(preparation, directory);
    if (!(await readScratchMount(directory))) {
      const unit = await readScratchUnit(intent.value.unit);
      if (unit.ActiveState !== 'active') {
        throw scratchHeld();
      }
      await setTimeout(25);
      continue;
    }
    const helper = await verifyScratchUnit(directory, observed);
    const mount = await verifyScratchMount(directory, observed);
    await verifyScratchImage(directory, intent.value);
    await chown(paths.mountpoint, 1000, 1000);
    await chmod(paths.mountpoint, 0o700);
    return sealResourceFile(join(directory, 'scratch-active.json'), scratchActiveSchema, {
      intent_sha256: intent.sha256,
      invocation_id: helper.unit.InvocationID,
      process: helper.process,
      cgroup_inode: helper.inode,
      mount,
    });
  }
  throw scratchHeld();
};

export const verifyBuilderScratch = async (preparation: PreparationOptions, directory: string) => {
  const facts = await scratchFacts(preparation, directory);
  if (!facts.active) {
    throw scratchHeld();
  }
  await verifyScratchImage(directory, facts.intent.value);
  await verifyScratchUnit(directory, facts);
  await verifyScratchMount(directory, facts);
  const root = await lstat(scratchPaths(directory).mountpoint);
  if (!root.isDirectory()) {
    throw scratchHeld();
  }
};
