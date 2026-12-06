import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, objectChunkSchema, parseJson, toJsonValue } from '@malm/contracts';
import { preparationImageExportSchema } from '@malm/eval-contracts';
import type { PreparedEvalCandidate } from '@malm/eval-contracts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { preparationOptionsSchema } from '../../prepare.schema.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { observePreparationSlice } from '../resources.ts';
import { unfenced, verifyPreparationOwner } from '../containers/journal.ts';
import { dockerEnvironment, engineJson } from '../containers/engine.ts';
import { ownedImageExportSchema, ownedImageIdentitySchema } from './export.schema.ts';
import { preparationBuildBytes, preparationBytes } from './builder/files.ts';
import { sealResourceFile, resourceDirectory } from '../resource-files.ts';

export const exportOwnedImage = async (
  input: PreparationOptions,
  image: string,
  signal?: AbortSignal,
  outputFormat: 'archive' | 'layout' = 'layout',
) => {
  signal?.throwIfAborted();
  const preparation = preparationOptionsSchema.parse(input);
  await verifyPreparationOwner(preparation);
  await unfenced(preparation);
  const { active } = await observePreparationSlice(preparation);
  const group = (await readFile('/proc/self/cgroup', 'utf8')).trim();
  if (!group.startsWith(`0::${active.cgroup}/`)) {
    throw new Error('OCI export must run inside its preparation resource slice.');
  }
  const resolved = await engineJson(
    'GET',
    `/v1.56/images/${encodeURIComponent(image)}/json`,
    null,
    ownedImageIdentitySchema,
  );
  signal?.throwIfAborted();
  const siblingBytes =
    (await preparationBuildBytes(preparation)) - (await preparationBytes(preparation.directory));
  const exportBudget = preparation.resources.disk_mib * 1024 ** 2 - siblingBytes;
  if (exportBudget <= 0) {
    throw new Error('Preparation disk budget exhausted by retained build evidence.');
  }
  const child = spawn(
    '/usr/bin/python3',
    [
      '-I',
      '-B',
      evaluationRuntimeFile('preparation/docker/build/export_image.py'),
      preparation.directory,
      resolved.Id,
      resolved.Os,
      resolved.Architecture,
      String(exportBudget),
      active.cgroup,
      outputFormat,
    ],
    { env: dockerEnvironment, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  const failure = { aborted: false };
  const kill = () => {
    failure.aborted = true;
    child.kill('SIGKILL');
  };
  signal?.addEventListener('abort', kill, { once: true });
  if (signal?.aborted) {
    kill();
  }
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 16384) {
      kill();
    } else {
      chunks.push(chunk);
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 16384) {
      kill();
    }
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', () => {
      reject(new Error('OCI export process unavailable.'));
    });
    child.once('close', resolve);
  }).finally(() => {
    signal?.removeEventListener('abort', kill);
  });
  signal?.throwIfAborted();
  if (failure.aborted || code !== 0) {
    throw new Error('Bounded OCI export failed; retained export files require inspection.');
  }
  await observePreparationSlice(preparation);
  await unfenced(preparation);
  const result = ownedImageExportSchema.parse(parseJson(Buffer.concat(chunks).toString()));
  const base = join(
    preparation.directory,
    outputFormat === 'layout' ? '.oci-build-contexts' : '.oci-exports',
  );
  if (
    result.image_id !== resolved.Id ||
    result.directory !==
      (outputFormat === 'layout' ? join(result.archive, '..', 'layout') : undefined) ||
    !result.archive.startsWith(`${base}/`) ||
    !/^image-[a-z0-9_]+\/image\.tar$/u.test(result.archive.slice(base.length + 1))
  ) {
    throw new Error('OCI export receipt does not match the owned image.');
  }
  return result;
};

export const retainPreparedImage = async (
  preparation: PreparationOptions,
  candidate: PreparedEvalCandidate,
) => {
  const exported = await exportOwnedImage(
    preparation,
    candidate.runtime.image,
    undefined,
    'archive',
  );
  if (exported.image_id !== candidate.runtime.image_id) {
    throw new Error('Prepared image changed before its portable export.');
  }
  const { archive } = exported;
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(archive)) {
    const data = objectChunkSchema.parse(chunk);
    bytes += data.byteLength;
    hash.update(data);
  }
  await sealResourceFile(
    join(resourceDirectory(preparation), 'image-export.json'),
    preparationImageExportSchema,
    {
      protocol: 'preparation_image_export_v1',
      owner: preparation.owner,
      candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
      archive,
      archive_sha256: hash.digest('hex'),
      archive_bytes: bytes,
      digest: exported.digest,
      image_id: exported.image_id,
      platform: candidate.runtime.platform,
    },
  );
};
