import {
  credentialHeaders,
  currentApiKey,
  apiClientError,
  cliVersionHeaders,
  retryApiRead,
  rejectedApiResponse,
} from '../../client.ts';
import { createHttpClient } from '@malm/http-client';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, mkdir, lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { z } from 'zod';
import type { checkpointFileSchema } from '@malm/eval-contracts';
import type { loadAccount } from '../../account.ts';
import { CliError } from '../../../errors.ts';
import { apiKeySchema } from '../../account.schema.ts';

export const artifactBytes = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  path: string,
  expected: z.infer<typeof checkpointFileSchema>,
  consume: (chunk: Uint8Array) => Promise<void>,
  signal: AbortSignal,
) => {
  const url = new URL(path, account.origin);
  if (
    url.origin !== account.origin ||
    !path.startsWith('/v1/') ||
    url.hash ||
    url.username ||
    url.password ||
    !apiKeySchema.safeParse(account.key).success
  ) {
    throw apiClientError(
      'ARTIFACT_REQUEST_INVALID',
      'The artifact request origin or path is invalid.',
    );
  }
  await retryApiRead(async () => {
    const response = await createHttpClient(account.origin)(url.pathname + url.search, {
      timeoutMs: null,
      signal,
      headers: {
        ...credentialHeaders(currentApiKey(account.key)),
        ...cliVersionHeaders(),
        Accept: 'application/octet-stream',
      },
    });
    try {
      if (response.status !== 200) {
        throw await rejectedApiResponse(
          response.status,
          typeof response.headers['retry-after'] === 'string'
            ? response.headers['retry-after']
            : undefined,
          response.body,
        );
      }
      if (
        response.headers['content-length'] !== String(expected.bytes) ||
        response.headers['x-content-sha256'] !== expected.sha256 ||
        (response.headers['content-encoding'] &&
          response.headers['content-encoding'] !== 'identity')
      ) {
        throw apiClientError(
          'ARTIFACT_INVALID',
          'Artifact headers differ from the frozen manifest.',
        );
      }
      let bytes = 0;
      const hash = createHash('sha256');
      for await (const chunk of response.body) {
        if (!(chunk instanceof Uint8Array)) {
          throw new Error('Invalid artifact stream.');
        }
        bytes += chunk.byteLength;
        if (bytes > expected.bytes) {
          throw new Error('Artifact exceeds its byte limit.');
        }
        hash.update(chunk);
        await consume(chunk);
      }
      if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) {
        throw apiClientError('ARTIFACT_INVALID', 'Artifact bytes differ from the frozen manifest.');
      }
    } finally {
      response.body.destroy();
    }
  }, signal);
};

export const createDownloadDirectory = async (selected: string, paths: string[]) => {
  const path = resolve(selected),
    parent = dirname(path);
  if ((await realpath(parent)) !== parent) {
    throw apiClientError('DOWNLOAD_PATH_INVALID', 'The download parent cannot contain links.');
  }
  if (
    new Set(paths).size !== paths.length ||
    paths.some((value) => paths.some((other) => value !== other && other.startsWith(`${value}/`)))
  ) {
    throw apiClientError('DOWNLOAD_PATH_INVALID', 'Choose a non-conflicting file inventory.');
  }
  await mkdir(path, { mode: 0o700 });
  const target = await lstat(path);
  if (!target.isDirectory() || target.isSymbolicLink() || (await realpath(path)) !== path) {
    throw apiClientError(
      'DOWNLOAD_PATH_INVALID',
      'The download destination must be a new private directory.',
    );
  }
  return path;
};

export const createDownloadOutputDirectory = async (selected: string, paths: string[]) => {
  const path = resolve(selected);
  return createDownloadDirectory(join(await realpath(dirname(path)), basename(path)), paths);
};

export const createArtifactDirectories = async (root: string, path: string) => {
  let directory = root;
  const parents = new Set([root]);
  for (const part of path.split('/').slice(0, -1)) {
    directory = join(directory, part);
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(directory)) !== directory) {
      throw apiClientError('DOWNLOAD_PATH_INVALID', 'Artifact directories cannot contain links.');
    }
    parents.add(directory);
  }
  return { directory, parents };
};

export const writeArtifact = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  route: string,
  root: string,
  descriptor: z.infer<typeof checkpointFileSchema>,
  signal: AbortSignal,
) => {
  const { directory, parents } = await createArtifactDirectories(root, descriptor.path);
  const path = join(directory, basename(descriptor.path));
  const file = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await artifactBytes(
      account,
      route,
      descriptor,
      async (chunk) => {
        await file.writeFile(chunk);
      },
      signal,
    );
    const stored = await file.stat(),
      target = await lstat(path);
    if (
      stored.nlink !== 1 ||
      !target.isFile() ||
      target.isSymbolicLink() ||
      stored.ino !== target.ino ||
      stored.dev !== target.dev ||
      (await realpath(path)) !== path
    ) {
      throw apiClientError(
        'DOWNLOAD_PATH_INVALID',
        'Artifact destination changed during transfer.',
      );
    }
    await file.sync();
    for (const parent of parents) {
      const folder = await open(
        parent,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
  } finally {
    // Preserve partial bytes: this pathname may now belong to a replacement file.
    await file.close();
  }
};

export const resultError = (error: Error, download: boolean) =>
  error instanceof CliError
    ? error
    : new CliError({
        code: download ? 'DOWNLOAD_INCOMPLETE' : 'RESULTS_UNAVAILABLE',
        message: download
          ? 'Evidence download did not complete; retained partial files are not a verified bundle.'
          : 'Could not read verified result evidence securely.',
        hint: download
          ? 'Preserve partial files and retry with a new output directory. No cloud execution was changed.'
          : 'Check the selected account and IDs, then repeat the read. No execution is retried.',
      });
