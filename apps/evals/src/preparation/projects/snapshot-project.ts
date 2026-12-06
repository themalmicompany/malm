import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';

const excludedNames = new Set([
  '.git',
  '.malm',
  'node_modules',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.ssh',
  '.aws',
]);
const excluded = (name: string) =>
  excludedNames.has(name) || /^\.env(?:\.|$)/u.test(name) || /\.(?:pem|key|p12|pfx)$/iu.test(name);

/** Read only explicitly selected files. The same byte stream is hashed and copied. */
export const snapshotProject = async (root: string, include: string[], destination?: string) => {
  const project = await realpath(root).catch(() => {
    throw new Error(
      `Project directory ${root} cannot be read. Check source.path relative to eval.json and directory permissions, then retry setup.`,
    );
  });
  if (destination) {
    const target = join(await realpath(dirname(destination)), basename(destination));
    const path = relative(project, target);
    if (path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path))) {
      throw new Error(
        'Preparation storage must be outside the source project. Move the project or MALM_HOME so snapshotting cannot include its own output.',
      );
    }
  }
  const files = new Map<string, { path: string; sha256: string; executable: boolean }>();
  const skipped = new Set<string>();
  const visit = async (path: string, explicitlyIncluded: boolean): Promise<void> => {
    const segments = path.split('/');
    if (segments.some(excluded)) {
      if (explicitlyIncluded) {
        throw new Error(
          `source.include selects excluded path ${path}. Credentials, dependencies and generated storage must not enter the build. Select source files instead.`,
        );
      }
      skipped.add(path);
      return;
    }
    // Check every component, including parents of an explicitly selected file.
    for (let index = 1; index <= segments.length; index += 1) {
      const part = segments.slice(0, index).join('/');
      const info = await lstat(join(project, part)).catch(() => {
        throw new Error(
          `Selected project path ${part} cannot be read under ${project}. Correct source.include or file permissions and retry setup.`,
        );
      });
      if (info.isSymbolicLink()) {
        throw new Error(
          `Project path ${part} is a symlink. Include real files/directories inside the project; symlinks are not followed or copied.`,
        );
      }
    }
    const absolute = join(project, path);
    const info = await lstat(absolute);
    if (info.isDirectory()) {
      for (const name of (await readdir(absolute)).sort()) {
        await visit(`${path}/${name}`, false);
      }
      return;
    }
    if (!info.isFile()) {
      throw new Error(
        `Project input ${path} is not a regular file. Include only source files and directories.`,
      );
    }
    if (files.has(path)) {
      return;
    }
    const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      bytes = await file.readFile();
    } finally {
      await file.close();
    }
    if (bytes.subarray(0, 80).toString().startsWith('version https://git-lfs.github.com/spec/v1')) {
      throw new Error(
        `Project file ${path} is a Git LFS pointer. LFS downloads are not supported; commit the actual file to the repository.`,
      );
    }
    const executable = (info.mode & 0o111) !== 0;
    files.set(path, { path, sha256: createHash('sha256').update(bytes).digest('hex'), executable });
    if (destination) {
      const target = join(destination, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { mode: executable ? 0o755 : 0o644 });
    }
  };
  for (const path of include) {
    if (
      !path ||
      /[\\\0]/u.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..')
    ) {
      throw new Error(
        `Invalid include path ${JSON.stringify(path)}. Use relative file/directory names inside the project.`,
      );
    }
    await visit(path, true);
  }
  if (!files.size) {
    throw new Error(
      'source.include selected no usable files. Include the project manifest and source files, then retry setup.',
    );
  }
  const manifest = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    sha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
    files: manifest,
    excluded: [...skipped].sort(),
  };
};
