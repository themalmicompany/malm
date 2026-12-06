import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { transferBuilderOutputs } from './builder-transfer.ts';

const digest = (body: string) => createHash('sha256').update(body).digest('hex');
const archive = 'oci layout';
const marker = 'verified\n';
const inventory = {
  archive: {
    path: 'candidate-build-test/candidate.tar',
    sha256: digest(archive),
    bytes: archive.length,
  },
  evidence: [
    {
      path: 'candidate-build-test/probes/verified',
      sha256: digest(marker),
      bytes: marker.length,
    },
  ],
};

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'malm-builder-transfer-')));
  const executable = join(root, 'kubectl');
  const directory = join(root, 'builder');
  const output = join(directory, 'candidate-build-test');
  const calls = join(root, 'calls');
  await mkdir(join(output, 'probes'), { recursive: true });
  await writeFile(join(output, 'candidate.tar'), archive);
  await writeFile(join(output, 'probes', 'verified'), marker);
  await writeFile(
    executable,
    [
      '#!/bin/sh',
      'set -eu',
      `printf '%s\\n' exec >> "${calls}"`,
      'export MALM_RUNTIME_POD_UID=original',
      'while [ "$1" != -- ]; do shift; done',
      'shift',
      'exec "$@"',
    ].join('\n'),
    { mode: 0o700 },
  );
  const config = { CONTROLLER_KUBECTL: executable, CONTROLLER_KUBECONFIG: '/fixture' };
  const pod = { namespace: 'builder', name: 'builder-test', uid: 'original', directory };
  return { root, config, pod, calls, output, destination: join(root, 'received') };
};

test('one UID-checked stream seals the archive and all evidence', async () => {
  const data = await fixture();
  try {
    await transferBuilderOutputs(
      data.config,
      data.pod,
      inventory,
      data.destination,
      1024,
      new AbortController().signal,
    );
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\n');
    await expect(readFile(join(data.destination, 'image.tar'), 'utf8')).resolves.toBe(archive);
    await expect(readFile(join(data.destination, 'probes', 'verified'), 'utf8')).resolves.toBe(
      marker,
    );
    await expect(
      transferBuilderOutputs(
        data.config,
        data.pod,
        inventory,
        data.destination,
        1024,
        new AbortController().signal,
      ),
    ).rejects.toThrow('already been received');
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\n');
    const sealed = await stat(join(data.destination, 'image.tar'));
    expect(sealed.mode & 0o777).toBe(0o400);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test.each(['replacement UID', 'truncated archive', 'excess bytes', 'disk bound'] as const)(
  'an invalid transfer leaves no sealed bundle or pending directory for %s',
  async (kind) => {
    const data = await fixture();
    try {
      if (kind === 'truncated archive') {
        await writeFile(join(data.output, 'candidate.tar'), archive.slice(1));
      }
      if (kind === 'excess bytes') {
        await writeFile(join(data.output, 'probes', 'verified'), marker + 'x');
      }
      const pod = kind === 'replacement UID' ? { ...data.pod, uid: 'different' } : data.pod;
      const bound = kind === 'disk bound' ? 1 : 1024;
      await expect(
        transferBuilderOutputs(
          data.config,
          pod,
          inventory,
          data.destination,
          bound,
          new AbortController().signal,
        ),
      ).rejects.toThrow();
      const paths = await readdir(data.root);
      expect(paths).not.toContain('received');
      expect(paths.some((path) => path.startsWith('.preparation-output-'))).toBe(false);
    } finally {
      await rm(data.root, { recursive: true, force: true });
    }
  },
);
