import { readImage } from '../../containers/engine.ts';
import { hashOwnedBuildFile } from '../builder/output.ts';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  builderArchiveSchema,
  builderClientFactSchema,
  builderLoadIntentSchema,
  builderLoadConfirmedSchema,
  builderLoadForbiddenSchema,
} from '../builder.schema.ts';
import { readResourceFile, sealResourceFile } from '../../resource-files.ts';
import { optionalFact } from '../../containers/journal.ts';
import { containerRemovedSchema, OwnedContainerError } from '../../containers/containers.schema.ts';
const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');
export const assertBuilderV2ImportSettled = async (directory: string, profileSha: string) => {
  const intent = await optionalFact(
    join(directory, 'image-load-intent.json'),
    builderLoadIntentSchema,
  );
  const issued = await optionalFact(
    join(directory, 'client-load-issued.json'),
    builderClientFactSchema,
  );
  const forbidden = await optionalFact(
    join(directory, 'image-load-forbidden.json'),
    builderLoadForbiddenSchema,
  );
  if (intent) {
    if (forbidden) {
      throw held();
    }
    const archive = await readResourceFile(join(directory, 'archive.json'), builderArchiveSchema);
    const build = await readResourceFile(
      join(directory, 'client-build-settled.json'),
      builderClientFactSchema,
    );
    const receipt = await readResourceFile(
      join(directory, 'client-load-settled.json'),
      builderClientFactSchema,
    );
    let confirmed = await optionalFact(
      join(directory, 'image-load-confirmed.json'),
      builderLoadConfirmedSchema,
    );
    if (
      !issued ||
      issued.value.profile_sha256 !== profileSha ||
      receipt.value.profile_sha256 !== profileSha ||
      issued.value.args_sha256 !==
        canonicalJson(
          toJsonValue([
            'image',
            'load',
            '--platform',
            archive.value.platform,
            '--input',
            archive.value.archive,
          ]),
        ).hash ||
      receipt.value.args_sha256 !== issued.value.args_sha256 ||
      intent.value.profile_sha256 !== profileSha ||
      archive.value.profile_sha256 !== profileSha ||
      intent.value.archive_receipt_sha256 !== archive.sha256 ||
      intent.value.archive_sha256 !== archive.value.archive_sha256 ||
      intent.value.root_digest !== archive.value.root_digest ||
      intent.value.config_digest !== archive.value.config_digest ||
      intent.value.tag !== archive.value.tag ||
      intent.value.platform !== archive.value.platform ||
      archive.value.build_receipt_sha256 !== build.sha256 ||
      build.value.state !== 'acknowledged' ||
      build.value.exit_code !== 0 ||
      !build.value.settled ||
      receipt.value.state !== 'acknowledged' ||
      receipt.value.exit_code !== 0 ||
      !receipt.value.settled ||
      archive.value.archive !== join(directory, 'build-output.oci.tar')
    ) {
      throw held();
    }
    if (!confirmed) {
      const bytes = await hashOwnedBuildFile(archive.value.archive, archive.value.fsize_limit);
      const metadata = await hashOwnedBuildFile(
        join(directory, 'build-output.metadata.json'),
        65536,
      );
      const image = await readImage(archive.value.tag ?? archive.value.root_digest);
      if (
        image.Id !== archive.value.root_digest ||
        `${image.Os}/${image.Architecture}` !== archive.value.platform ||
        bytes.bytes !== archive.value.bytes ||
        bytes.sha256 !== archive.value.archive_sha256 ||
        metadata.sha256 !== archive.value.metadata_sha256
      ) {
        throw held();
      }
      confirmed = await sealResourceFile(
        join(directory, 'image-load-confirmed.json'),
        builderLoadConfirmedSchema,
        {
          schema_version: 1,
          intent_sha256: intent.sha256,
          client_receipt_sha256: receipt.sha256,
          archive_receipt_sha256: archive.sha256,
          image_id: image.Id,
          tag: archive.value.tag,
          observed_at: new Date().toISOString(),
        },
      );
    }
    if (
      confirmed.value.intent_sha256 !== intent.sha256 ||
      confirmed.value.client_receipt_sha256 !== receipt.sha256 ||
      confirmed.value.archive_receipt_sha256 !== archive.sha256 ||
      confirmed.value.image_id !== archive.value.root_digest ||
      confirmed.value.tag !== archive.value.tag
    ) {
      throw held();
    }
    // A verified Docker import can be reconciled from its sealed receipts.
    await rm(archive.value.archive, { force: true });
    return;
  }
  if (
    issued ||
    (await optionalFact(
      join(directory, 'image-load-confirmed.json'),
      builderLoadConfirmedSchema,
    )) ||
    (await optionalFact(join(directory, 'client-load-settled.json'), builderClientFactSchema))
  ) {
    throw held();
  }
  const removed = await readResourceFile(join(directory, 'removed.json'), containerRemovedSchema);
  if (forbidden) {
    if (
      forbidden.value.profile_sha256 !== profileSha ||
      forbidden.value.removed_sha256 !== removed.sha256
    ) {
      throw held();
    }
  } else {
    await sealResourceFile(
      join(directory, 'image-load-forbidden.json'),
      builderLoadForbiddenSchema,
      {
        schema_version: 1,
        profile_sha256: profileSha,
        removed_sha256: removed.sha256,
        load_never_issued: true,
        observed_at: new Date().toISOString(),
      },
    );
  }
  if (
    (await optionalFact(join(directory, 'image-load-intent.json'), builderLoadIntentSchema)) ||
    (await optionalFact(join(directory, 'client-load-issued.json'), builderClientFactSchema))
  ) {
    throw held();
  }
  // With import durably forbidden, the output tar is disposable. Keep its receipts and logs.
  await rm(join(directory, 'build-output.oci.tar'), { force: true });
};
