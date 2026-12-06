import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { expect, test } from 'vitest';
import { inspectAnalysisEvidence } from './evidence.probe.ts';
const image = process.env['MALM_ANALYSIS_TEST_NODE_IMAGE'];
const execute = promisify(execFile);
// The probe and runtime are copied into the image, so a remote Docker daemon needs no bind mount of this checkout.
const probeImage = async (base: string, runtime: boolean) => {
  const context = await mkdtemp(join(tmpdir(), 'malm-sealed-fixture-'));
  const tag = `malm-analysis-sealed-fixture:${randomUUID()}`;
  try {
    await build({
      entryPoints: ['tests/flows/analysis/evidence.probe.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: join(context, 'probe.mjs'),
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
      logLevel: 'warning',
    });
    const install = runtime
      ? // Same as apps/api/Dockerfile: the slim image has no CA bundle, and CRACI's build trust needs one.
        'WORKDIR /opt/runtime\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*\nCOPY runtime/package.json runtime/package-lock.json ./\nRUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=http\nCOPY runtime/ ./\n'
      : '';
    if (runtime) {
      await cp('.local/eval-artifact', join(context, 'runtime'), { recursive: true });
    }
    await writeFile(
      join(context, 'Dockerfile'),
      `FROM ${base}\n${install}COPY probe.mjs /opt/probe/probe.mjs\nWORKDIR /opt/probe\n`,
    );
    await execute(
      'docker',
      ['build', '--label', 'malm.owner=codex-pr113-analysis', '-t', tag, context],
      { timeout: 180000, maxBuffer: 1024 ** 2 },
    );
    return tag;
  } finally {
    await rm(context, { recursive: true });
  }
};
const expected = {
  sourcePinned: true,
  attempt: 2,
  originalTrial: true,
  steps: 206,
  document: 'artifact',
  originPinned: true,
  graded: 0,
  sourceUnchanged: true,
  changedRejected: true,
  ready: {
    sourcePinned: true,
    status: 'running',
    coverage: true,
    gradingPolicy: true,
    originPinned: true,
  },
};
test.skipIf(process.platform !== 'linux' && !image)(
  'native cloud analysis retains late traces, documents, identities and immutable bytes',
  async () => {
    if (process.platform === 'linux') {
      expect(await inspectAnalysisEvidence()).toStrictEqual(expected);
      return;
    }
    expect.assert(image);
    const installed = await probeImage(image, false);
    try {
      const actual: unknown = JSON.parse(
        (
          await execute(
            'docker',
            [
              'run',
              '--rm',
              '--network=none',
              '--memory=768m',
              '--cpus=1',
              '--read-only',
              '--tmpfs',
              '/tmp:rw,nosuid,size=256m',
              installed,
              'node',
              'probe.mjs',
            ],
            { timeout: 60000, maxBuffer: 1024 ** 2 },
          )
        ).stdout,
      );
      expect(actual).toStrictEqual(expected);
    } finally {
      await execute('docker', ['image', 'rm', '--force', installed]);
    }
  },
  250000,
);

test.skipIf(!image)(
  'sealed offline analysis entry and report assets work with the real UID and cgroup limits',
  async () => {
    expect.assert(image);
    const installed = await probeImage(image, true);
    try {
      const result = await execute(
        'docker',
        [
          'run',
          '--rm',
          '--network=none',
          '--memory=768m',
          '--memory-swap=768m',
          '--pids-limit=192',
          '--cpus=0.5',
          '--read-only',
          '--tmpfs',
          '/tmp:rw,nosuid,size=256m',
          '--env',
          'MALM_ANALYSIS_TEST_RUNTIME_DIR=/opt/runtime',
          installed,
          'node',
          'probe.mjs',
          '--packaged',
        ],
        { timeout: 60000, maxBuffer: 1024 ** 2 },
      );
      const actual: unknown = JSON.parse(result.stdout);
      expect(actual).toStrictEqual({
        code: 0,
        output: '{"ok":true}',
        preparedOwner: 2000,
        fingerprint: true,
        sealedViews: true,
        unchangedTrial: true,
        ready: {
          code: 0,
          output: '{"ok":true}',
          sourcePinned: true,
          partial: true,
          fingerprint: true,
        },
      });
    } finally {
      await execute('docker', ['image', 'rm', '--force', installed]);
    }
  },
  250000,
);
