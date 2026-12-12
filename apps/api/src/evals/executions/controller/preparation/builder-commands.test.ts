import { expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:child_process', async (importOriginal) =>
  (await import('./builder-host.fixture.ts')).childProcessDouble(await importOriginal()),
);
vi.mock('../control.ts', async () => (await import('./builder-host.fixture.ts')).controlDouble());
vi.mock('../runtime/child.ts', async () =>
  (await import('./builder-host.fixture.ts')).childDouble(),
);
vi.mock('../runtime/child-pod.ts', async () =>
  (await import('./builder-host.fixture.ts')).childPodDouble(),
);
vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./builder-host.fixture.ts')).filesDouble(await importOriginal()),
);

import {
  builderBaseCommand,
  builderRuntimeCommand,
  builderRuntimeScript,
} from './builder-commands.ts';
import { runBuilderCommand } from './builder-exec.ts';
import { config } from './builder.fixture.ts';
import { replyToBuilderExec } from './builder-host.fixture.ts';

test('the builder entry exits 125 when its manifest is missing and 126 when it mismatches', () => {
  const directory = mkdtempSync(join(tmpdir(), 'malm-builder-'));
  try {
    const manifestPath = join(directory, 'build-manifest.json');
    const entrypoint = join(directory, 'preparation-builder.js');
    const sha = 'a'.repeat(64);

    // Missing manifest: the script fails closed with 125 before any checksum
    // command runs.
    const missingCommand = builderRuntimeScript({
      manifestPath,
      entrypoint,
      runtimeSha256: sha,
      requestBytes: 0,
    });
    const missing = spawnSync('/bin/sh', missingCommand.slice(1), { encoding: 'utf8' });
    expect(missing.status).toBe(125);

    // A present manifest whose checksum differs exits 126. The builder uses GNU
    // sha256sum, so provide a portable shim that computes the digest with Node.
    writeFileSync(manifestPath, 'fixture manifest');
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    const shim = [
      '#!/usr/bin/env node',
      "const { createHash } = require('crypto');",
      "const { readFileSync } = require('fs');",
      'const path = process.argv[2];',
      "console.log(createHash('sha256').update(readFileSync(path)).digest('hex') + '  ' + path);",
      '',
    ].join('\n');
    writeFileSync(join(bin, 'sha256sum'), shim, { mode: 0o755 });
    const wrongCommand = builderRuntimeScript({
      manifestPath,
      entrypoint,
      runtimeSha256: sha,
      requestBytes: 0,
    });
    const wrong = spawnSync('/bin/sh', wrongCommand.slice(1), {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
    });
    expect(wrong.status).toBe(126);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Run a command through `runBuilderCommand` and capture the remote shell it builds. */
const captureBuilderShell = async (command: string[]) => {
  const pod = { namespace: 'malm-builder', name: 'builder-abc', uid: 'uid-123' };
  let script = '';
  let shellArgs: string[] = [];
  replyToBuilderExec((args, callback) => {
    // The remote command is always `-- /bin/sh -c <uid script> sh <uid> <command...>`.
    const separator = args.indexOf('--');
    script = args[separator + 3] ?? '';
    shellArgs = args.slice(separator + 4);
    callback(null, '');
    return { stdin: { end: vi.fn(), once: vi.fn() }, kill: vi.fn() };
  });
  await runBuilderCommand(
    config,
    { pod, command, input: 'ignored', timeout: 30000 },
    new AbortController().signal,
  );
  return { script, shellArgs, uid: pod.uid };
};

test('the staging and producer exec scripts both refuse when the pod UID differs', async () => {
  const staging = builderBaseCommand(1024);
  const producer = builderRuntimeCommand(config.CONTROLLER_RUNTIME_SHA256, 2);
  for (const command of [staging, producer]) {
    const { script, shellArgs } = await captureBuilderShell(command);
    const refused = spawnSync('/bin/sh', ['-c', script, ...shellArgs], {
      encoding: 'utf8',
      env: { ...process.env, MALM_RUNTIME_POD_UID: 'someone-else' },
    });
    expect(refused.status).toBe(126);
  }
});

test('the builder exec runs the command when the pod UID matches', async () => {
  const { script, shellArgs, uid } = await captureBuilderShell(['true']);
  const accepted = spawnSync('/bin/sh', ['-c', script, ...shellArgs], {
    encoding: 'utf8',
    env: { ...process.env, MALM_RUNTIME_POD_UID: uid },
  });
  expect(accepted.status).toBe(0);
});
