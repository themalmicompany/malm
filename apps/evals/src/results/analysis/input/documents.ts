import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import type { TrialRecord } from '@malm/eval-contracts';
import { resolveEvidencePath } from '../../../evidence/utils/read-evidence-file.ts';
import { credentialFile } from '../../../evidence/review/package-evidence.ts';
import { analysisHash } from '../settings.ts';
import type { AnalysisDocument } from './documents.schema.ts';
import { errorCode } from '@malm/os-compat';

/** Read retained task files only; hashing does not retain bodies during ordinary result reads. */
export const readAnalysisDocuments = async (
  directory: string,
  trial: Pick<TrialRecord, 'harbor_directory' | 'scenario_id'>,
  preparation: boolean,
  contents = false,
) => {
  const root = await resolveEvidencePath(directory, '.');
  const files: AnalysisDocument[] = [];
  let bytes = 0;
  let exhausted = false;
  const unavailable = (
    path: string,
    reason: NonNullable<AnalysisDocument['reason']>,
  ): AnalysisDocument => ({
    path,
    status: 'unavailable',
    sha256: null,
    bytes: null,
    text: null,
    reason,
  });
  const read = async (target: string, path: string, size: number): Promise<AnalysisDocument> => {
    const file = await open(target, 'r');
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const chunks: string[] = [];
      let readBytes = 0;
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (!bytesRead) {
          break;
        }
        readBytes += bytesRead;
        if (readBytes > 64 * 1024 * 1024 || bytes + readBytes > 128 * 1024 * 1024) {
          exhausted = true;
          return unavailable(path, 'size_limit');
        }
        const part = buffer.subarray(0, bytesRead);
        if (part.includes(0)) {
          return unavailable(path, 'binary');
        }
        let text: string;
        try {
          text = decoder.decode(part, { stream: true });
        } catch {
          return unavailable(path, 'binary');
        }
        hash.update(part);
        if (contents) {
          chunks.push(text);
        }
      }
      let tail: string;
      try {
        tail = decoder.decode();
      } catch {
        return unavailable(path, 'binary');
      }
      if (readBytes !== size) {
        return unavailable(path, 'unreadable');
      }
      bytes += readBytes;
      return {
        path,
        status: 'available',
        sha256: hash.digest('hex'),
        bytes: readBytes,
        text: contents ? chunks.join('') + tail : null,
        reason: null,
      };
    } finally {
      await file.close();
    }
  };
  const visit = async (path: string): Promise<boolean> => {
    if (exhausted) {
      return false;
    }
    if (files.length >= 10000) {
      files.push(unavailable(path, 'count_limit'));
      exhausted = true;
      return false;
    }
    try {
      const target = await resolveEvidencePath(root, path);
      const metadata = await lstat(join(root, path));
      if (metadata.isSymbolicLink() || target !== resolve(root, path)) {
        files.push(unavailable(path, 'symlink'));
      } else if (credentialFile.test(basename(path))) {
        files.push(unavailable(path, 'credential'));
      } else if (metadata.isDirectory()) {
        for (const name of (await readdir(target)).sort()) {
          if (!(await visit(join(path, name)))) {
            break;
          }
        }
      } else if (!metadata.isFile()) {
        files.push(unavailable(path, 'unreadable'));
      } else if (metadata.size > 64 * 1024 * 1024 || bytes + metadata.size > 128 * 1024 * 1024) {
        files.push(unavailable(path, 'size_limit'));
        exhausted = true;
      } else {
        files.push(await read(target, path, metadata.size));
      }
    } catch (error) {
      files.push(unavailable(path, errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable'));
    }
    return !exhausted;
  };
  if (trial.harbor_directory) {
    await visit(join(relative(directory, trial.harbor_directory), 'steps/task/artifacts'));
  }
  if (preparation) {
    await visit(join('evidence/preparation', trial.scenario_id));
  }
  return {
    files,
    sha256: analysisHash(JSON.stringify(files.map((file) => ({ ...file, text: null })))),
  };
};
