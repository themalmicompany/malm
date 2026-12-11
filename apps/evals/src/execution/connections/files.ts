import { constants } from 'node:fs';
import { mkdir, open, unlink, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { connectionFilesSchema, parseJson } from '@malm/contracts';

/** Runs inside the trial, never in a build context or product-server filesystem. */
export const materializeConnectionFiles = async (input: unknown) => {
  const files = connectionFilesSchema.parse(input);
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if ((await realpath(dirname(path))) !== dirname(path)) {
      throw new Error('Credential parent directories cannot contain symlinks.');
    }
    const file = await open(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(value);
    } finally {
      await file.close();
    }
  }
};
if (import.meta.main) {
  const path = process.argv[2];
  if (path !== '/tmp/malm-connection-input.json') {
    throw new Error('Expected private trial credential input.');
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 131072 || stat.mode & 0o077) {
      throw new Error('Invalid private trial input.');
    }
    await materializeConnectionFiles(parseJson(await file.readFile('utf8')));
  } catch {
    throw new Error('Private credential file setup failed.');
  } finally {
    await file.close();
    await unlink(path);
  }
}
