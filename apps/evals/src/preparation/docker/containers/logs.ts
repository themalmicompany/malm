import type { z } from 'zod';
import { join, dirname, resolve } from 'node:path';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { sha256 } from '@malm/contracts';
import { createDiagnosticRedactor } from '../../../evidence/utils/diagnostic-redactor.ts';
import { syncDirectory } from '../../../storage/io/atomic-file.ts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import type { containerInspectionSchema } from './containers.schema.ts';
import { OwnedContainerError, containerDiagnosticSchema } from './containers.schema.ts';
import { dockerCommand } from './engine.ts';
import { sealContainerFact, optionalFact } from './journal.ts';

export const verifyRetainedContainerLogs = async (directory: string, containerId: string) => {
  const existing = await optionalFact(
    join(directory, 'diagnostic.json'),
    containerDiagnosticSchema,
  );
  if (existing) {
    const file = await open(
      join(directory, 'diagnostic.log'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await file.stat();
      if (
        !before.isFile() ||
        before.uid !== process.getuid?.() ||
        before.mode & 0o277 ||
        before.size !== existing.value.bytes ||
        before.size > 65536
      ) {
        throw new OwnedContainerError('OWNED_CONTAINER_HELD');
      }
      const body = Buffer.alloc(before.size + 1);
      let bytes = 0;
      while (bytes < body.length) {
        const read = await file.read(body, bytes, body.length - bytes, bytes);
        if (!read.bytesRead) {
          break;
        }
        bytes += read.bytesRead;
      }
      const after = await file.stat();
      if (
        bytes !== before.size ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        sha256(body.subarray(0, bytes)) !== existing.value.log_sha256 ||
        existing.value.container_id !== containerId
      ) {
        throw new OwnedContainerError('OWNED_CONTAINER_HELD');
      }
    } finally {
      await file.close();
    }
    return true;
  }
  return false;
};
export const retainContainerLogs = async (
  preparation: PreparationOptions,
  directory: string,
  container: z.infer<typeof containerInspectionSchema>,
  logPath?: string,
) => {
  if (await verifyRetainedContainerLogs(directory, container.Id)) {
    return;
  }
  const output = await dockerCommand(['logs', '--tail', '200', container.Id], { maxBuffer: 65536 });
  if (output.code !== 0 && !output.truncated) {
    throw new OwnedContainerError('OWNED_CONTAINER_HELD');
  }
  const secrets = container.Config.Env.flatMap((value) => {
    const split = value.indexOf('=');
    return /token|secret|password|credential|auth|api.?key/iu.test(value.slice(0, split))
      ? [value.slice(split + 1)]
      : [];
  });
  const redact = createDiagnosticRedactor(secrets);
  const text = (value: Buffer) => {
    let body = value.toString('utf8');
    if (output.truncated) {
      body = body.slice(0, Math.max(0, body.lastIndexOf('\n')));
    }
    return redact(body);
  };
  let body = Buffer.from(`${text(output.stdout)}${text(output.stderr)}`);
  const capped = body.length > 65536;
  if (capped) {
    body = body.subarray(0, 65536);
    body = body.subarray(0, Math.max(0, body.lastIndexOf(10)));
  }
  const log = await open(
    join(directory, 'diagnostic.log'),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await log.writeFile(body);
    await log.chmod(0o400);
    await log.sync();
  } finally {
    await log.close();
  }
  await syncDirectory(directory);
  const diagnostic = {
    schema_version: 1 as const,
    container_id: container.Id,
    log_sha256: sha256(body),
    bytes: body.length,
    truncated: output.truncated || capped,
    exit_code: container.State.ExitCode,
  };
  await sealContainerFact(
    join(directory, 'diagnostic.json'),
    containerDiagnosticSchema,
    diagnostic,
  );
  if (logPath) {
    if (
      resolve(logPath) !== logPath ||
      !logPath.startsWith(`${preparation.directory}/`) ||
      (await realpath(dirname(logPath))) !== dirname(logPath)
    ) {
      throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
    }
    const file = await open(
      logPath,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.mode & 0o077) {
        throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
      }
      const available = Math.max(0, 65536 - metadata.size);
      await file.writeFile(body.subarray(0, available));
      await file.sync();
    } finally {
      await file.close();
    }
    await syncDirectory(dirname(logPath));
  }
};
