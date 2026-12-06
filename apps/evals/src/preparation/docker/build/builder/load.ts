import { join } from 'node:path';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import type { OwnedBuildExecution } from '../builder.schema.ts';
import {
  builderArchiveSchema,
  builderClientFactSchema,
  builderLoadIntentSchema,
  builderLoadConfirmedSchema,
  builderLoadForbiddenSchema,
} from '../builder.schema.ts';
import { readResourceFile, sealResourceFile } from '../../resource-files.ts';
import { optionalFact, unfenced } from '../../containers/journal.ts';
import { OwnedContainerError } from '../../containers/containers.schema.ts';
import { readImage } from '../../containers/engine.ts';
import { runBuilderClient } from './client.ts';
import { hashOwnedBuildFile } from './output.ts';
const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');

export const loadOwnedBuildArchive = async (
  preparation: PreparationOptions,
  operation: { directory: string; operation: string },
  profileSha: string,
  config: string,
  execution: OwnedBuildExecution,
) => {
  await unfenced(preparation);
  const directory = operation.directory;
  if (
    await optionalFact(join(directory, 'image-load-forbidden.json'), builderLoadForbiddenSchema)
  ) {
    throw held();
  }
  const archive = await readResourceFile(join(directory, 'archive.json'), builderArchiveSchema);
  if (
    archive.value.profile_sha256 !== profileSha ||
    archive.value.archive !== join(directory, 'build-output.oci.tar')
  ) {
    throw held();
  }
  const actual = await hashOwnedBuildFile(archive.value.archive, archive.value.fsize_limit);
  const metadata = await hashOwnedBuildFile(join(directory, 'build-output.metadata.json'), 65536);
  if (
    actual.bytes !== archive.value.bytes ||
    actual.sha256 !== archive.value.archive_sha256 ||
    metadata.sha256 !== archive.value.metadata_sha256
  ) {
    throw held();
  }
  execution.signal?.throwIfAborted();
  const intent = await sealResourceFile(
    join(directory, 'image-load-intent.json'),
    builderLoadIntentSchema,
    {
      schema_version: 1,
      profile_sha256: profileSha,
      archive_receipt_sha256: archive.sha256,
      archive_sha256: archive.value.archive_sha256,
      root_digest: archive.value.root_digest,
      config_digest: archive.value.config_digest,
      tag: archive.value.tag,
      platform: archive.value.platform,
      authority: 'may_have_imported',
      issued_at: new Date().toISOString(),
    },
  );
  await unfenced(preparation);
  if (
    await optionalFact(join(directory, 'image-load-forbidden.json'), builderLoadForbiddenSchema)
  ) {
    throw held();
  }
  const output = await runBuilderClient(
    preparation,
    operation,
    profileSha,
    config,
    'load',
    ['image', 'load', '--platform', archive.value.platform, '--input', archive.value.archive],
    execution,
  );
  const receipt = await readResourceFile(
    join(directory, 'client-load-settled.json'),
    builderClientFactSchema,
  );
  const image = await readImage(archive.value.tag ?? archive.value.root_digest);
  if (
    receipt.value.state !== 'acknowledged' ||
    receipt.value.exit_code !== 0 ||
    !receipt.value.settled ||
    image.Id !== archive.value.root_digest ||
    `${image.Os}/${image.Architecture}` !== archive.value.platform
  ) {
    throw held();
  }
  await sealResourceFile(join(directory, 'image-load-confirmed.json'), builderLoadConfirmedSchema, {
    schema_version: 1,
    intent_sha256: intent.sha256,
    client_receipt_sha256: receipt.sha256,
    archive_receipt_sha256: archive.sha256,
    image_id: image.Id,
    tag: archive.value.tag,
    observed_at: new Date().toISOString(),
  });
  if (output.stdout.toString('utf8').includes('Error unpacking image')) {
    throw new Error('Owned image import completed but unpacking failed.');
  }
  return { stdout: Buffer.from(`${image.Id}\n`), stderr: output.stderr };
};
