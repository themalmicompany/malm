import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { checkOutputFile } from '../../grading/shared/check-output-file.ts';
import { gradingObservationsSchema } from '../observations.schema.ts';
import { readFileObservations } from './read-file-observations.ts';

const manifestPath = 'steps/task/artifacts/manifest.json';
const workspace = {
  source: '/workspace',
  destination: 'artifacts/workspace',
  type: 'directory',
  status: 'ok',
  service: null,
};
const unknown = {
  exists: null,
  bytes: null,
  sha256: null,
  evidence: [{ path: manifestPath }],
  limitation:
    'The requested file was not verifiably collected. Its existence in the container is unknown.',
};
const unknownExplanation =
  'File exists is unknown; missing collection does not prove absence. File nonempty is unknown; missing collection does not prove absence.';

/** Read one required file from a Harbor step layout and grade it as the trial grader does. */
const grade = async (options: {
  manifest: object[];
  path?: string;
  hostDirectory?: boolean;
  hostEntries?: string[];
  active?: boolean;
  expect?: { exists?: boolean; nonempty?: boolean };
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-file-observations-'));
  try {
    await mkdir(join(directory, 'steps/task/artifacts'), { recursive: true });
    await writeFile(join(directory, manifestPath), JSON.stringify(options.manifest));
    if (options.hostDirectory ?? true) {
      await mkdir(join(directory, 'steps/task/artifacts/workspace'));
    }
    for (const entry of options.hostEntries ?? []) {
      await mkdir(join(directory, 'steps/task/artifacts/workspace', entry), { recursive: true });
    }
    const requirement = {
      id: 'eval-file',
      kind: 'file' as const,
      path: options.path ?? 'eval.json',
      expect: options.expect ?? { exists: true, nonempty: true },
    };
    const files = await readFileObservations(
      directory,
      manifestPath,
      [requirement],
      '/workspace',
      options.active ?? false,
    );
    const finding = checkOutputFile(
      requirement,
      gradingObservationsSchema.parse({
        shell: [],
        cli: [],
        mcp: [],
        files,
        call_coverage: 'complete',
        call_count_evidence: [],
        limitations: [],
      }),
    );
    return { file: files[0], verdict: finding.verdict, explanation: finding.explanation };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test('a file absent from a completely collected directory grades fail', async () => {
  expect(await grade({ manifest: [workspace] })).toStrictEqual({
    file: {
      path: 'eval.json',
      exists: false,
      bytes: null,
      sha256: null,
      evidence: [{ path: manifestPath, pointer: '/0' }, { path: 'steps/task/artifacts/workspace' }],
      limitation: null,
    },
    verdict: 'fail',
    explanation:
      'File exists: expected true, recorded false. File nonempty: expected true, but the file is absent.',
  });
});

test('an absent file fails a content-only expectation', async () => {
  const { verdict, explanation } = await grade({
    manifest: [workspace],
    expect: { nonempty: true },
  });
  expect({ verdict, explanation }).toStrictEqual({
    verdict: 'fail',
    explanation: 'File nonempty: expected true, but the file is absent.',
  });
});

test.each<[string, Parameters<typeof grade>[0]]>([
  ['the directory collection failed', { manifest: [{ ...workspace, status: 'failed' }] }],
  [
    'no collection entry exists',
    {
      manifest: [
        { ...workspace, source: '/logs/artifacts', destination: 'artifacts/logs/artifacts' },
      ],
    },
  ],
  [
    'the path is outside every collected directory',
    { manifest: [workspace], path: '/etc/eval.json' },
  ],
  ['the host copy of the directory is missing', { manifest: [workspace], hostDirectory: false }],
  ['the path is a directory, not a file', { manifest: [workspace], hostEntries: ['eval.json'] }],
  ['the trial is still active', { manifest: [workspace], active: true }],
])('a missing file stays unknown when %s', async (_name, options) => {
  expect(await grade(options)).toStrictEqual({
    file: { path: options.path ?? 'eval.json', ...unknown },
    verdict: 'ungradable',
    explanation: unknownExplanation,
  });
});
