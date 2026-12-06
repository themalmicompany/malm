import { readFile, lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  containerIntentSchema,
  scratchIntentSchema,
  scratchIssuedSchema,
} from '@malm/eval-contracts';
import {
  privateResourceDirectory,
  readResourceFile,
} from '../../preparation/docker/resource-files.ts';
import { bootId, command, rootOnly } from '../../preparation/docker/resources/manager.ts';
import { kernelDiskDirectorySchema } from '../../preparation/docker/build/scratch/scratch.schema.ts';
import {
  fileIdentity,
  scratchUnit,
  verifyScratchImage,
} from '../../preparation/docker/build/scratch/observe.ts';
import { readDiskMount } from './host.ts';

// The trusted helper owns one fixed-size disk; only the controller unmounts and removes it.
rootOnly();
if (process.argv.length !== 3) {
  throw new Error('A sealed preparation disk directory is required.');
}
const directory = kernelDiskDirectorySchema.parse(process.argv[2]);
await privateResourceDirectory(directory);
const container = await readResourceFile(join(directory, 'intent.json'), containerIntentSchema);
const disk = await readResourceFile(join(directory, 'scratch-intent.json'), scratchIntentSchema);
const issued = await readResourceFile(join(directory, 'scratch-issued.json'), scratchIssuedSchema);
const hash = (value: Parameters<typeof toJsonValue>[0]) => canonicalJson(toJsonValue(value)).hash;
const image = join(directory, 'scratch.ext4');
const mountpoint = join(directory, 'scratch');
const point = await lstat(mountpoint);
if (
  disk.value.filesystem !== 'ext4' ||
  issued.value.intent_sha256 !== disk.sha256 ||
  container.value.kind !== 'rootless_build_disk_v3' ||
  basename(directory) !== container.value.operation_id ||
  disk.value.container_intent_sha256 !== container.sha256 ||
  disk.value.resource_sha256 !== container.value.resource_sha256 ||
  hash(disk.value.controller) !== hash(container.value.controller) ||
  disk.value.controller.boot_id !== (await bootId()) ||
  disk.value.unit !== scratchUnit(container.value.operation_id) ||
  (await readFile('/proc/self/cgroup', 'utf8')).trim() !==
    `0::${container.value.cgroup}/${disk.value.unit}` ||
  !point.isDirectory() ||
  point.uid !== 0 ||
  point.mode & 0o077 ||
  hash(await fileIdentity(mountpoint)) !== hash(disk.value.mountpoint) ||
  (await readDiskMount(mountpoint))
) {
  throw new Error('Preparation disk ownership differs; preserve the disk and its evidence.');
}
await verifyScratchImage(directory, disk.value);
await command('mount', ['-t', 'ext4', '-o', 'loop,rw,nosuid,nodev', image, mountpoint]);
// Failure leaves the mount held for the controller's verified recovery, never detached blindly.
const mounted = await readDiskMount(mountpoint);
if (mounted?.fstype !== 'ext4' || mounted.source !== image) {
  throw new Error('Preparation loop device does not match its sealed disk.');
}
while (await readDiskMount(mountpoint)) {
  await delay(250);
}
