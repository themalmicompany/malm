import { createHash } from 'node:crypto';
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { snapshotProject } from '../../projects/snapshot-project.ts';
import { readBuilderLocalSource, stagePluginFolder } from './local-source.ts';

const signal = () => new AbortController().signal;

/** A minimal 64-bit Linux ELF header with no program headers: enough for the
 * static platform/architecture check without executing anything. */
const elf = (machine: number) => {
  const bytes = Buffer.alloc(64);
  bytes[0] = 0x7f;
  bytes[1] = 0x45;
  bytes[2] = 0x4c;
  bytes[3] = 0x46;
  bytes[4] = 2; // ELFCLASS64
  bytes[5] = 1; // ELFDATA2LSB
  bytes[6] = 1; // EV_CURRENT
  bytes.writeUInt16LE(2, 16); // ET_EXEC
  bytes.writeUInt16LE(machine, 18);
  bytes.writeUInt32LE(1, 20); // EV_CURRENT
  bytes.writeUInt16LE(64, 52); // e_ehsize
  bytes.writeUInt16LE(56, 54); // e_phentsize
  bytes.writeUInt16LE(0, 56); // e_phnum
  return bytes;
};

const expected = (body: Buffer) => ({
  sha256: createHash('sha256').update(body).digest('hex'),
  bytes: body.length,
});

/** A 64-bit little-endian ELF with one PT_INTERP program header naming `loader`. */
const dynamicElf = (machine: number, loader: string) => {
  const interpreter = Buffer.from(loader, 'utf8');
  const body = Buffer.alloc(120 + interpreter.length + 1);
  elf(machine).copy(body, 0);
  body.writeBigUInt64LE(64n, 32); // e_phoff
  body.writeUInt16LE(1, 56); // e_phnum
  body.writeUInt32LE(3, 64); // PT_INTERP
  body.writeBigUInt64LE(120n, 64 + 8); // p_offset
  body.writeBigUInt64LE(BigInt(interpreter.length + 1), 64 + 32); // p_filesz
  interpreter.copy(body, 120);
  return body;
};

const withSource = async (body: Buffer, run: (path: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-builder-local-'));
  const path = join(directory, 'local-source');
  try {
    await writeFile(path, body, { mode: 0o600 });
    await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('the builder re-reads the streamed local executable and accepts a matching ELF', async () => {
  const body = elf(183); // EM_AARCH64
  await withSource(body, async (path) => {
    const read = await readBuilderLocalSource({
      sourcePath: path,
      expected: expected(body),
      platform: 'linux/arm64',
      signal: signal(),
    });
    // A static ET_EXEC has no PT_INTERP, so no loader probe is required.
    expect(read).toStrictEqual({ body });
  });
});

test('the builder returns the interpreter of a dynamic executable', async () => {
  const body = dynamicElf(183, '/lib/ld-linux-aarch64.so.1');
  await withSource(body, async (path) => {
    const read = await readBuilderLocalSource({
      sourcePath: path,
      expected: expected(body),
      platform: 'linux/arm64',
      signal: signal(),
    });
    expect(read).toStrictEqual({ body, interpreter: '/lib/ld-linux-aarch64.so.1' });
  });
});

test('the builder refuses a local executable shared by a hard link', async () => {
  const body = elf(183);
  await withSource(body, async (path) => {
    await link(path, path + '-second');
    const error = await readBuilderLocalSource({
      sourcePath: path,
      expected: expected(body),
      platform: 'linux/arm64',
      signal: signal(),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'PreparationPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  });
});

test('the builder refuses a local executable whose size differs from the verified upload', async () => {
  const body = elf(183);
  await withSource(body, async (path) => {
    const error = await readBuilderLocalSource({
      sourcePath: path,
      expected: { sha256: expected(body).sha256, bytes: body.length + 1 },
      platform: 'linux/arm64',
      signal: signal(),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'PreparationPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  });
});

test('the builder refuses local executable bytes that differ from the verified upload', async () => {
  const body = elf(183);
  await withSource(body, async (path) => {
    const error = await readBuilderLocalSource({
      sourcePath: path,
      expected: { sha256: '0'.repeat(64), bytes: body.length },
      platform: 'linux/arm64',
      signal: signal(),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'PreparationPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  });
});

test('the builder refuses a local executable built for another platform', async () => {
  const body = elf(62); // EM_X86_64, but arm64 was requested
  await withSource(body, async (path) => {
    const error = await readBuilderLocalSource({
      sourcePath: path,
      expected: expected(body),
      platform: 'linux/arm64',
      signal: signal(),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'PreparationPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
    expect(error instanceof Error ? error.message : '').toContain('architecture');
  });
});

test('the builder refuses a local executable that is not an ELF', async () => {
  const body = Buffer.from('#!/bin/sh\necho not an elf\n');
  await withSource(body, async (path) => {
    const error = await readBuilderLocalSource({
      sourcePath: path,
      expected: expected(body),
      platform: 'linux/arm64',
      signal: signal(),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'PreparationPodError',
      code: 'PREPARATION_LOCAL_SOURCE_INVALID',
    });
  });
});

const bundle = (files: { path: string; content: string; executable?: true }[]) =>
  Buffer.from(
    JSON.stringify({
      files: files.map(({ content, ...file }) => ({
        ...file,
        content: Buffer.from(content).toString('base64'),
      })),
    }),
  );

test('a plugin folder bundle is staged through the project snapshot and records its digest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-folder-'));
  try {
    const staged = join(directory, 'staged');
    const sha256 = await stagePluginFolder(
      bundle([
        { path: '.claude-plugin/plugin.json', content: '{"name":"demo"}' },
        { path: 'skills/demo/SKILL.md', content: '# Demo' },
      ]),
      staged,
    );
    expect(await readFile(join(staged, 'files/skills/demo/SKILL.md'), 'utf8')).toBe('# Demo');
    expect(await readFile(join(staged, 'sha256'), 'utf8')).toBe(`${sha256}\n`);
    const again = await snapshotProject(join(staged, 'files'), undefined);
    expect(again.sha256).toBe(sha256);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an executable file in a plugin folder bundle stays executable and is part of the digest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-folder-exec-'));
  try {
    const hook = { path: 'hooks/check.sh', content: '#!/bin/sh\n' };
    const plain = await stagePluginFolder(bundle([hook]), join(directory, 'plain'));
    const staged = join(directory, 'staged');
    const executable = await stagePluginFolder(bundle([{ ...hook, executable: true }]), staged);
    expect((await stat(join(staged, 'files/hooks/check.sh'))).mode & 0o111).not.toBe(0);
    expect((await stat(join(directory, 'plain/files/hooks/check.sh'))).mode & 0o111).toBe(0);
    expect(executable).not.toBe(plain);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ['parent traversal', '../escape.txt'],
  ['absolute path', '/etc/escape.txt'],
  ['dot segment', 'a/./b.txt'],
  ['hidden file', '.npmrc'],
])('a plugin folder bundle with a %s is refused', async (_name, path) => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-folder-bad-'));
  try {
    await expect(
      stagePluginFolder(bundle([{ path, content: 'x' }]), join(directory, 'staged')),
    ).rejects.toThrow();
    await expect(readFile(join(directory, 'escape.txt'))).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
