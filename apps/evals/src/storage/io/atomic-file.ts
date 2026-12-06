import { v4 as randomUUID } from 'uuid';
import { constants } from 'node:fs';
import { link, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export const syncDirectory = async (path: string) => {
  const directory = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
};

export const durableDirectory = async (path: string) => {
  const firstCreated = await mkdir(path, { recursive: true, mode: 0o700 });
  if (!firstCreated) {
    return;
  }
  const boundary = dirname(firstCreated);
  for (let current = path; current !== boundary; current = dirname(current)) {
    await syncDirectory(current);
  }
  await syncDirectory(boundary);
};

export const atomicFile = async (path: string, content: string | Uint8Array, replace = false) => {
  const temporary = `${path}.${randomUUID()}.pending`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    if (replace) {
      await rename(temporary, path);
    } else {
      await link(temporary, path);
    }
    await syncDirectory(dirname(path));
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }
};
