import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { evaluationRuntimeFile } from '../../../../runtime-file.ts';
import { dockerEnvironment } from '../../containers/engine.ts';
import { sealResourceFile, readResourceFile } from '../../resource-files.ts';
import {
  builderArchiveSchema,
  builderArchiveResultSchema,
  builderClientFactSchema,
} from '../builder.schema.ts';

export const validateOwnedBuildArchive = async (
  preparation: PreparationOptions,
  directory: string,
  profileSha: string,
  platform: string,
  tag: string | undefined,
  limit: number,
) => {
  if (
    !directory.startsWith(`${preparation.directory}.containers/`) ||
    limit > (preparation.resources.disk_mib * 1024 ** 2) / 2
  ) {
    throw new Error('Invalid owned archive budget or scope.');
  }
  const child = spawn(
    '/usr/bin/python3',
    [
      '-I',
      '-B',
      evaluationRuntimeFile('preparation/docker/build/images/validate_archive.py'),
      directory,
      platform,
      tag ?? '',
      String(limit),
    ],
    { env: dockerEnvironment, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const chunks: Buffer[] = [];
  let bytes = 0;
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
  }, 65000);
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 16384) {
      child.kill('SIGKILL');
    } else {
      chunks.push(chunk);
    }
  });
  child.stderr.resume();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', () => {
      reject(new Error('Owned archive validator unavailable.'));
    });
    child.once('close', resolve);
  }).finally(() => {
    clearTimeout(timer);
  });
  if (code !== 0 || bytes > 16384) {
    throw new Error('Owned OCI archive validation failed.');
  }
  const result = builderArchiveResultSchema.parse(
    parseJson(Buffer.concat(chunks).toString('utf8')),
  );
  const receipt = await readResourceFile(
    join(directory, 'client-build-settled.json'),
    builderClientFactSchema,
  );
  if (
    receipt.value.state !== 'acknowledged' ||
    !receipt.value.settled ||
    receipt.value.exit_code !== 0 ||
    result.archive !== join(directory, 'build-output.oci.tar') ||
    result.platform !== platform ||
    result.tag !== (tag ?? null)
  ) {
    throw new Error('Owned archive differs from its acknowledged build.');
  }
  return sealResourceFile(join(directory, 'archive.json'), builderArchiveSchema, {
    ...result,
    schema_version: 1,
    profile_sha256: profileSha,
    build_receipt_sha256: receipt.sha256,
    fsize_limit: limit,
  });
};

export const hashOwnedBuildFile = async (path: string, limit: number) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.uid !== 0 ||
      before.nlink !== 1 ||
      (before.mode & 0o777) !== 0o400 ||
      before.size > limit
    ) {
      throw new Error('Owned build output is not sealed and bounded.');
    }
    const hash = createHash('sha256'),
      bytes = Buffer.alloc(65536);
    let length = 0;
    while (length <= before.size) {
      const result = await file.read(bytes, 0, bytes.length, length);
      if (!result.bytesRead) {
        break;
      }
      hash.update(bytes.subarray(0, result.bytesRead));
      length += result.bytesRead;
    }
    const after = await file.stat();
    if (
      length !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.mode !== after.mode
    ) {
      throw new Error('Owned build output changed while reading.');
    }
    return { sha256: hash.digest('hex'), bytes: length };
  } finally {
    await file.close();
  }
};
