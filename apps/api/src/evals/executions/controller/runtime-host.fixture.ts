import { constants } from 'node:fs';
import { join } from 'node:path';

/**
 * A no-DAC filesystem for controller tests. The local controller runs as uid 0
 * with gid 2000 and no `CAP_DAC_OVERRIDE`, so a `2000:2000 0700` directory is
 * opaque to it; children run as uid 2000. Every operation checks the same
 * permission bits the kernel would, so a child that cannot enter its directory,
 * or a controller that enters a directory it handed away, fails with `EACCES`.
 */

export const controllerUid = 0;
export const runtimeUid = 2000;
export const runtimeGid = 2000;

export type HostNodeKind = 'directory' | 'file' | 'symlink' | 'fifo' | 'socket';
export type HostNode = {
  kind: HostNodeKind;
  uid: number;
  gid: number;
  mode: number;
  nlink: number;
  body: Buffer;
};

const fail = (code: string, path: string) =>
  Object.assign(new Error(`${code}: ${path}`), { code, path });
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
const makeNode = (kind: HostNodeKind, overrides: Partial<HostNode> = {}): HostNode => ({
  kind,
  uid: controllerUid,
  gid: runtimeGid,
  mode: kind === 'directory' ? 0o700 : 0o600,
  nlink: 1,
  body: Buffer.alloc(0),
  ...overrides,
});

/** Permission bits for `uid` against `entry`, using the controller's gid 2000. */
const allowed = (entry: HostNode, uid: number) => {
  if (entry.uid === uid) {
    return (entry.mode >> 6) & 7;
  }
  if (entry.gid === runtimeGid) {
    return (entry.mode >> 3) & 7;
  }
  return entry.mode & 7;
};

const infoOf = (entry: HostNode) => ({
  uid: entry.uid,
  gid: entry.gid,
  mode: entry.mode,
  nlink: entry.nlink,
  size: entry.body.length,
  isFile: () => entry.kind === 'file',
  isDirectory: () => entry.kind === 'directory',
  isSymbolicLink: () => entry.kind === 'symlink',
});

export type AccessNeed = { read?: boolean; write?: boolean; enter?: boolean };
export type AccessLookup = (path: string) => HostNode | undefined;

/**
 * Walk `path` as `uid`. Every parent must grant traverse, and the final entry
 * must grant `read`, `write` and `enter` when asked. Used by both the in-memory
 * fixture and real-filesystem tests that overlay controller ownership.
 */
export const assertRuntimeAccess = (
  lookup: AccessLookup,
  path: string,
  uid: number,
  need: AccessNeed = {},
) => {
  const parts = path.split('/').filter(Boolean);
  let current = '/';
  for (const part of parts) {
    const entry = lookup(current);
    if (!entry) {
      throw fail('ENOENT', current);
    }
    if (entry.kind !== 'directory') {
      throw fail('ENOTDIR', current);
    }
    if ((allowed(entry, uid) & 1) === 0) {
      throw fail('EACCES', current);
    }
    current = join(current, part);
  }
  const entry = lookup(current);
  if (!entry) {
    throw fail('ENOENT', current);
  }
  if (need.enter && (allowed(entry, uid) & 1) === 0) {
    throw fail('EACCES', current);
  }
  if (need.read && (allowed(entry, uid) & 4) === 0) {
    throw fail('EACCES', current);
  }
  if (need.write && (allowed(entry, uid) & 2) === 0) {
    throw fail('EACCES', current);
  }
  return entry;
};

export type RuntimeHost = {
  nodes: Map<string, HostNode>;
  reset(): void;
  seed(path: string, kind: HostNodeKind, overrides?: Partial<HostNode>): HostNode;
  at(path: string): HostNode | undefined;
  /** Called for a durable `wx` creation, so a test can record fact publication. */
  onCreate?: ((path: string) => void) | undefined;
  child: {
    enter(path: string): void;
    write(path: string, body?: string): void;
    mkdir(path: string, mode?: number): void;
  };
  /**
   * Every read `tar -C source -cf - .` performs, checked as the controller.
   * Staging is a controller read, so a directory handed to uid 2000 fails here
   * exactly as the real transfer would.
   */
  assertStagingReadable(source: string): void;
  fileSystem(): Record<string, unknown>;
};

export const createRuntimeHost = (): RuntimeHost => {
  const nodes = new Map<string, HostNode>();
  const handles = new Map<number, string>();
  let nextFd = 3;

  const lookup = (path: string) => nodes.get(path);
  const requireEntry = (path: string) => {
    const entry = lookup(path);
    if (!entry) {
      throw fail('ENOENT', path);
    }
    return entry;
  };
  const check = (path: string, uid: number, need: AccessNeed = {}) =>
    assertRuntimeAccess(lookup, path, uid, need);
  const requireDirectory = (path: string, uid: number, need: AccessNeed = {}) => {
    const entry = check(path, uid, { ...need, enter: true });
    if (entry.kind !== 'directory') {
      throw fail('ENOTDIR', path);
    }
    return entry;
  };
  const create = (path: string, entry: HostNode) => {
    nodes.set(path, entry);
    return entry;
  };

  const reset = () => {
    nodes.clear();
    handles.clear();
    nodes.set('/', makeNode('directory', { gid: 0, mode: 0o755 }));
  };
  reset();

  const seed = (path: string, kind: HostNodeKind, overrides: Partial<HostNode> = {}) => {
    const entry = makeNode(kind, overrides);
    nodes.set(path, entry);
    return entry;
  };

  const child = {
    enter(path: string) {
      requireDirectory(path, runtimeUid);
    },
    write(path: string, body = '') {
      requireDirectory(parentOf(path), runtimeUid, { write: true });
      create(path, makeNode('file', { uid: runtimeUid, body: Buffer.from(body) }));
    },
    mkdir(path: string, mode = 0o700) {
      requireDirectory(parentOf(path), runtimeUid, { write: true });
      create(path, makeNode('directory', { uid: runtimeUid, mode }));
    },
  };

  const names = (path: string) => {
    const prefix = path === '/' ? '/' : path + '/';
    return [...nodes.keys()]
      .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
      .map((key) => key.slice(prefix.length))
      .sort();
  };

  const assertStagingReadable = (source: string) => {
    const walk = (path: string) => {
      for (const name of names(path)) {
        const nested = join(path, name);
        const entry = requireEntry(nested);
        if (entry.kind === 'symlink') {
          // `tar` copies a link itself; it never follows one out of the archive.
          continue;
        }
        if (entry.kind === 'directory') {
          requireDirectory(nested, controllerUid, { read: true });
          walk(nested);
          continue;
        }
        if (entry.kind === 'file' && (allowed(entry, controllerUid) & 4) === 0) {
          throw fail('EACCES', nested);
        }
      }
    };
    requireDirectory(source, controllerUid, { read: true });
    walk(source);
  };

  const creates = (flags: string | number) => {
    if (typeof flags === 'string') {
      return flags.includes('w') || flags.includes('a') || flags.includes('+');
    }
    return (flags & (constants.O_CREAT | constants.O_WRONLY | constants.O_RDWR)) !== 0;
  };

  /** `openCaptureFile` walks descriptor-relative paths on Linux hosts. */
  const resolvePath = (path: string) => {
    if (!path.startsWith('/proc/self/fd/')) {
      return path;
    }
    const [, , , fd, ...rest] = path.split('/');
    const base = handles.get(Number(fd));
    if (!base) {
      throw fail('ENOENT', path);
    }
    return join(base, ...rest);
  };

  const handleFor = (path: string) => {
    const fd = nextFd++;
    const handle = {
      fd,
      writeFile: async (body: string | Buffer | AsyncIterable<Buffer | string>) => {
        if (typeof body === 'string' || Buffer.isBuffer(body)) {
          requireEntry(path).body = Buffer.from(body);
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of body) {
          chunks.push(Buffer.from(chunk));
        }
        requireEntry(path).body = Buffer.concat(chunks);
      },
      chown: (uid: number, gid: number) => {
        const entry = requireEntry(path);
        entry.uid = uid;
        entry.gid = gid;
        return Promise.resolve();
      },
      sync: () => Promise.resolve(),
      close: () => {
        handles.delete(fd);
        return Promise.resolve();
      },
      stat: () => Promise.resolve(infoOf(requireEntry(path))),
      readFile: (options?: string | { encoding?: string }) => {
        const encoding = typeof options === 'string' ? options : options?.encoding;
        const body = Buffer.from(requireEntry(path).body);
        return Promise.resolve(encoding ? new TextDecoder(encoding).decode(body) : body);
      },
      read: (buffer: Buffer, offset: number, length: number, position: number) => {
        const body = requireEntry(path).body;
        const end = Math.min(body.length, position + length);
        const bytesRead = Math.max(0, end - position);
        body.copy(buffer, offset, position, end);
        return Promise.resolve({ bytesRead, buffer });
      },
      createReadStream: () => {
        throw new Error('The runtime host fixture does not stream file bodies.');
      },
    };
    handles.set(fd, path);
    return handle;
  };

  const open = (raw: string, flags: string | number, mode?: number) => {
    const path = resolvePath(raw);
    const numeric = typeof flags === 'number' ? flags : 0;
    if (typeof flags !== 'string' && numeric & constants.O_DIRECTORY) {
      requireDirectory(path, controllerUid, { read: true });
      return Promise.resolve(handleFor(path));
    }
    const existing = lookup(path);
    if (creates(flags)) {
      check(parentOf(path), controllerUid, { write: true });
      if (existing && (flags === 'wx' || numeric & constants.O_EXCL)) {
        return Promise.reject(fail('EEXIST', path));
      }
      if (!existing) {
        create(path, makeNode('file', { mode: mode ?? 0o666 }));
        if (flags === 'wx') {
          runtime.onCreate?.(path);
        }
      }
      return Promise.resolve(handleFor(path));
    }
    if (existing?.kind === 'symlink') {
      return Promise.reject(fail('ELOOP', path));
    }
    check(parentOf(path), controllerUid);
    const entry = requireEntry(path);
    if ((allowed(entry, controllerUid) & 4) === 0) {
      return Promise.reject(fail('EACCES', path));
    }
    return Promise.resolve(handleFor(path));
  };

  const fileSystem = (): Record<string, unknown> => ({
    chmod: (path: string, next: number) => {
      check(parentOf(path), controllerUid);
      const entry = requireEntry(path);
      // The controller has CHOWN but not FOWNER, so it cannot chmod a file it
      // does not own even as uid 0.
      if (entry.uid !== controllerUid) {
        return Promise.reject(fail('EPERM', path));
      }
      entry.mode = next;
      return Promise.resolve();
    },
    chown: (path: string, uid: number, gid = uid) => {
      check(parentOf(path), controllerUid);
      const entry = requireEntry(path);
      entry.uid = uid;
      entry.gid = gid;
      return Promise.resolve();
    },
    lchown: (path: string, uid: number, gid = runtimeGid) => {
      check(parentOf(path), controllerUid);
      const entry = requireEntry(path);
      entry.uid = uid;
      entry.gid = gid;
      return Promise.resolve();
    },
    lstat: (path: string) =>
      Promise.resolve().then(() => {
        if (path !== '/') {
          check(parentOf(path), controllerUid);
        }
        return infoOf(requireEntry(path));
      }),
    mkdir: (path: string, options: { recursive?: boolean; mode?: number } = {}) => {
      if (lookup(path)) {
        if (options.recursive) {
          return Promise.resolve(undefined);
        }
        return Promise.reject(fail('EEXIST', path));
      }
      const missing: string[] = [];
      for (let current = path; !lookup(current); current = parentOf(current)) {
        missing.unshift(current);
        if (current === '/') {
          break;
        }
      }
      for (const current of missing) {
        if (lookup(current)) {
          continue;
        }
        check(parentOf(current), controllerUid, { write: true });
        create(current, makeNode('directory', { mode: options.mode ?? 0o777 }));
      }
      return Promise.resolve(undefined);
    },
    open,
    link: (from: string, to: string) => {
      check(parentOf(to), controllerUid, { write: true });
      const source = requireEntry(from);
      if (lookup(to)) {
        return Promise.reject(fail('EEXIST', to));
      }
      // One inode, two names; unlinking either decrements the shared link count.
      source.nlink += 1;
      nodes.set(to, source);
      return Promise.resolve();
    },
    readdir: (path: string, options: { withFileTypes?: boolean } = {}) =>
      Promise.resolve().then(() => {
        requireDirectory(path, controllerUid, { read: true });
        const listed = names(path);
        if (!options.withFileTypes) {
          return listed;
        }
        return listed.map((name) => {
          const entry = requireEntry(join(path, name));
          return {
            name,
            isDirectory: () => entry.kind === 'directory',
            isFile: () => entry.kind === 'file',
            isSymbolicLink: () => entry.kind === 'symlink',
          };
        });
      }),
    readFile: (path: string, options?: string | { encoding?: string }) => {
      check(parentOf(path), controllerUid);
      const encoding = typeof options === 'string' ? options : options?.encoding;
      const entry = requireEntry(path);
      if ((allowed(entry, controllerUid) & 4) === 0) {
        return Promise.reject(fail('EACCES', path));
      }
      const body = Buffer.from(entry.body);
      return Promise.resolve(encoding ? new TextDecoder(encoding).decode(body) : body);
    },
    rename: (from: string, to: string) => {
      check(parentOf(from), controllerUid);
      check(parentOf(to), controllerUid, { write: true });
      requireEntry(from);
      if (lookup(to)) {
        return Promise.reject(fail('EEXIST', to));
      }
      for (const key of [...nodes.keys()]) {
        if (key === from || key.startsWith(from + '/')) {
          const moved = nodes.get(key);
          if (moved) {
            nodes.set(to + key.slice(from.length), moved);
            nodes.delete(key);
          }
        }
      }
      return Promise.resolve();
    },
    rm: (path: string, options: { recursive?: boolean } = {}) => {
      check(parentOf(path), controllerUid, { write: true });
      const entry = lookup(path);
      if (!entry) {
        return Promise.resolve();
      }
      if (entry.kind === 'directory' && !options.recursive) {
        return Promise.reject(fail('EISDIR', path));
      }
      for (const key of [...nodes.keys()]) {
        if (key === path || key.startsWith(path + '/')) {
          nodes.delete(key);
        }
      }
      return Promise.resolve();
    },
    unlink: (path: string) => {
      check(parentOf(path), controllerUid, { write: true });
      const entry = requireEntry(path);
      if (entry.kind === 'directory') {
        return Promise.reject(fail('EISDIR', path));
      }
      entry.nlink -= 1;
      nodes.delete(path);
      return Promise.resolve();
    },
    writeFile: (path: string, body: string | Buffer, options: { mode?: number } = {}) => {
      check(parentOf(path), controllerUid, { write: true });
      const entry = lookup(path) ?? create(path, makeNode('file', { mode: options.mode ?? 0o666 }));
      entry.body = Buffer.from(body);
      return Promise.resolve();
    },
  });

  const runtime: RuntimeHost = {
    nodes,
    reset,
    seed,
    at: lookup,
    child,
    assertStagingReadable,
    fileSystem,
    onCreate: undefined,
  };
  return runtime;
};

/** The fixture used by a test file; Vitest isolates module state per file. */
let shared: RuntimeHost | undefined;
export const runtimeHost = (): RuntimeHost => (shared ??= createRuntimeHost());
export const runtimeHostFileSystem = (): Record<string, unknown> => runtimeHost().fileSystem();
