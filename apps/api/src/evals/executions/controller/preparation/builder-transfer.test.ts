import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { ChildPodError } from '../runtime/child-access.ts';
import { transferBuilderOutputs } from './builder-transfer.ts';

const timeout = vi.hoisted(() => ({ ms: 30000 }));
vi.mock('../runtime/child-staging.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  exportTimeout: () => timeout.ms,
}));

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
      // A pod read answers from fixture files so each test scripts the cluster.
      `case " $* " in *" get "*)`,
      `  if [ -f "${root}/pod-gone" ]; then echo 'Error from server (NotFound): pods "builder-test" not found' >&2; exit 1; fi`,
      `  cat "${root}/pod.json"; exit 0;; esac`,
      `printf '%s\\n' exec >> "${calls}"`,
      // script-N runs on the Nth transfer attempt and may end it early.
      `attempt=$(wc -l < "${calls}" | tr -d ' ')`,
      `if [ -f "${root}/script-$attempt" ]; then . "${root}/script-$attempt"; fi`,
      'export MALM_RUNTIME_POD_UID=original',
      'while [ "$1" != -- ]; do shift; done',
      'shift',
      'exec "$@"',
    ].join('\n'),
    { mode: 0o700 },
  );
  await writeFile(
    join(root, 'pod.json'),
    JSON.stringify({ metadata: { uid: 'original' }, status: { phase: 'Running' } }),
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

const run = (data: Awaited<ReturnType<typeof fixture>>) =>
  transferBuilderOutputs(
    data.config,
    data.pod,
    inventory,
    data.destination,
    1024,
    new AbortController().signal,
  );

const failure = async (data: Awaited<ReturnType<typeof fixture>>) => {
  const error: unknown = await run(data).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ChildPodError)) {
    throw new Error('expected a ChildPodError', { cause: error });
  }
  return { code: error.code, message: error.message, cause: String(error.cause) };
};

test('a stream that drops while the same builder runs is rerun from scratch', async () => {
  const data = await fixture();
  try {
    await writeFile(join(data.root, 'script-1'), "printf 'oci'\nexit 0\n");
    await run(data);
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\nexec\n');
    await expect(readFile(join(data.destination, 'image.tar'), 'utf8')).resolves.toBe(archive);
    expect((await readdir(data.root)).some((path) => path.startsWith('.preparation-output-'))).toBe(
      false,
    );
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test.each([
  {
    name: 'gone',
    code: 'PREPARATION_BUILDER_LOST',
    pod: null,
    message: 'deleted or replaced',
  },
  {
    name: 'replaced',
    code: 'PREPARATION_BUILDER_LOST',
    pod: { metadata: { uid: 'other' }, status: { phase: 'Running' } },
    message: 'deleted or replaced',
  },
  {
    name: 'evicted',
    code: 'PREPARATION_BUILDER_LOST',
    pod: { metadata: { uid: 'original' }, status: { phase: 'Failed', reason: 'Evicted' } },
    message: 'evicted, most likely for node disk or memory pressure',
  },
  {
    name: 'evicted for its disk limit',
    code: 'PREPARATION_DISK_EXHAUSTED',
    pod: {
      metadata: { uid: 'original' },
      status: {
        phase: 'Failed',
        reason: 'Evicted',
        message: 'Pod ephemeral local storage usage exceeds the total limit of containers 4Gi. ',
        containerStatuses: [{ state: { terminated: { reason: 'Error', exitCode: 137 } } }],
      },
    },
    message: 'evicted for using more than its disk allowance',
  },
  {
    name: 'OOM killed',
    code: 'PREPARATION_OUT_OF_MEMORY',
    pod: {
      metadata: { uid: 'original' },
      status: {
        phase: 'Failed',
        containerStatuses: [{ state: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }],
      },
    },
    message: 'exit 137',
  },
])('an early end names the cause and does not retry when the builder is $name', async (item) => {
  const data = await fixture();
  try {
    await writeFile(join(data.root, 'script-1'), "printf 'oci'\nexit 0\n");
    if (item.pod) {
      await writeFile(join(data.root, 'pod.json'), JSON.stringify(item.pod));
    } else {
      await writeFile(join(data.root, 'pod-gone'), '');
    }
    const named = await failure(data);
    expect(named.code).toBe(item.code);
    expect(named.message).toContain(item.message);
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\n');
    expect((await readdir(data.root)).includes('received')).toBe(false);
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('the transfer timer is named and not retried', async () => {
  const data = await fixture();
  timeout.ms = 300;
  try {
    await writeFile(join(data.root, 'script-1'), 'exec sleep 5\n');
    const named = await failure(data);
    expect(named.code).toBe('PREPARATION_TRANSFER_TIMEOUT');
    expect(named.message).toContain('longer than its transfer limit');
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\n');
  } finally {
    timeout.ms = 30000;
    await rm(data.root, { recursive: true, force: true });
  }
});

test('a kubectl that keeps failing is retried twice, then named with its exit and stderr tail', async () => {
  const data = await fixture();
  try {
    for (const attempt of [1, 2, 3]) {
      await writeFile(
        join(data.root, `script-${String(attempt)}`),
        "echo 'connection reset by peer' >&2\nexit 7\n",
      );
    }
    const named = await failure(data);
    expect(named.code).toBe('PREPARATION_TRANSFER_FAILED');
    expect(named.message).toContain('exit 7');
    expect(named.cause).toContain('connection reset by peer');
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\nexec\nexec\n');
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});

test('a SHA-256 mismatch is refused and never retried', async () => {
  const data = await fixture();
  try {
    await writeFile(join(data.output, 'candidate.tar'), 'oci layouX');
    await expect(run(data)).rejects.toThrow('declared SHA-256');
    await expect(readFile(data.calls, 'utf8')).resolves.toBe('exec\n');
  } finally {
    await rm(data.root, { recursive: true, force: true });
  }
});
