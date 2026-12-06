import { assertDiskHelperStopped, assertDiskDetached } from '../../../../runtime/disk/host.ts';
import { lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { command } from '../../resources/manager.ts';
import { optionalFact, readOperation } from '../../containers/journal.ts';
import { readContainer } from '../../containers/engine.ts';
import { OwnedContainerError, containerIssuedSchema } from '../../containers/containers.schema.ts';
import { sealResourceFile } from '../../resource-files.ts';
import { syncDirectory } from '../../../../storage/io/atomic-file.ts';
import {
  scratchIntentSchema,
  scratchIssuedSchema,
  scratchClosedSchema,
  scratchRemovedSchema,
  scratchAbsentSchema,
} from './scratch.schema.ts';
import {
  scratchPaths,
  scratchUnit,
  scratchFacts,
  readScratchUnit,
  readScratchMount,
  verifyScratchImage,
  verifyScratchUnit,
  verifyScratchMount,
  fileIdentity,
  scratchHeld,
} from './observe.ts';
import { errorCode } from '@malm/os-compat';

const missing = async (path: string) => {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return true;
    }
    throw error;
  }
};
export const closeBuilderScratch = async (preparation: PreparationOptions, directory: string) => {
  const operation = await readOperation(preparation, directory),
    paths = scratchPaths(directory);
  // No engine create was issued, or its exact removal must already be durable.
  if (
    (await optionalFact(join(directory, 'create-issued.json'), containerIssuedSchema)) &&
    !operation.removed
  ) {
    throw scratchHeld();
  }
  try {
    await readContainer(operation.created?.value.container_id ?? operation.intent.value.name);
    throw scratchHeld();
  } catch (error) {
    if (!(error instanceof OwnedContainerError) || error.status !== 404) {
      throw error;
    }
  }
  const intent = await optionalFact(join(directory, 'scratch-intent.json'), scratchIntentSchema);
  if (!intent) {
    if (!(await missing(paths.image)) || (await readScratchMount(directory))) {
      throw scratchHeld();
    }
    await assertDiskHelperStopped(
      scratchUnit(operation.intent.value.operation_id),
      20,
      scratchHeld,
    );
    if (operation.intent.value.kind === 'rootless_build_disk_v3') {
      await sealResourceFile(join(directory, 'scratch-absent.json'), scratchAbsentSchema, {
        container_intent_sha256: operation.intent.sha256,
        helper_stopped: true,
        filesystem_unmounted: true,
        cache_absent: true,
      });
    }
    return;
  }
  const facts = await scratchFacts(preparation, directory);
  let closed = await optionalFact(join(directory, 'scratch-closed.json'), scratchClosedSchema);
  if (closed && closed.value.intent_sha256 !== intent.sha256) {
    throw scratchHeld();
  }
  if (!closed) {
    await verifyScratchImage(directory, intent.value);
    const issued = await optionalFact(join(directory, 'scratch-issued.json'), scratchIssuedSchema);
    if (issued && issued.value.intent_sha256 !== intent.sha256) {
      throw scratchHeld();
    }
    const unit = await readScratchUnit(intent.value.unit),
      mount = await readScratchMount(directory);
    if ((unit.ActiveState === 'active' || mount) && !issued) {
      throw scratchHeld();
    }
    if (unit.ActiveState === 'active') {
      await verifyScratchUnit(directory, facts);
    } else {
      await assertDiskHelperStopped(intent.value.unit, 20, scratchHeld);
    }
    if (mount) {
      await verifyScratchMount(directory, facts);
      await command('umount', [paths.mountpoint]);
    }
    if (await readScratchMount(directory)) {
      throw scratchHeld();
    }
    const after = await readScratchUnit(intent.value.unit);
    if (after.ActiveState === 'active') {
      try {
        await verifyScratchUnit(directory, facts);
        await command('systemctl', ['stop', intent.value.unit]);
      } catch {
        await assertDiskHelperStopped(intent.value.unit, 20, scratchHeld);
      }
    }
    await assertDiskHelperStopped(intent.value.unit, 20, scratchHeld);
    if (intent.value.filesystem === 'ext4') {
      await assertDiskDetached(paths.image);
    }
    const point = await lstat(paths.mountpoint);
    if (
      !point.isDirectory() ||
      point.uid !== 0 ||
      point.mode & 0o077 ||
      canonicalJson(toJsonValue(await fileIdentity(paths.mountpoint))).hash !==
        canonicalJson(toJsonValue(intent.value.mountpoint)).hash
    ) {
      throw scratchHeld();
    }
    closed = await sealResourceFile(join(directory, 'scratch-closed.json'), scratchClosedSchema, {
      intent_sha256: intent.sha256,
      helper_stopped: true,
      filesystem_unmounted: true,
    });
  }
  if (await readScratchMount(directory)) {
    throw scratchHeld();
  }
  await assertDiskHelperStopped(intent.value.unit, 20, scratchHeld);
  const removed = await optionalFact(join(directory, 'scratch-removed.json'), scratchRemovedSchema);
  if (removed && (removed.value.closed_sha256 !== closed.sha256 || !(await missing(paths.image)))) {
    throw scratchHeld();
  }
  if (!(await missing(paths.image))) {
    await verifyScratchImage(directory, intent.value);
    if (intent.value.filesystem === 'ext4') {
      await assertDiskDetached(paths.image);
    }
    await unlink(paths.image);
    await syncDirectory(directory);
  }
  if (!removed) {
    await sealResourceFile(join(directory, 'scratch-removed.json'), scratchRemovedSchema, {
      closed_sha256: closed.sha256,
      cache_absent: true,
    });
  }
};
