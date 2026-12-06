import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test, vi } from 'vitest';
import { createJudgeFixture } from '../../../review/review.fixture.ts';
import { readAnalysisDocuments } from '../input/documents.ts';

const artifactDirectory = (directory: string) =>
  join(directory, 'evidence/harbor/invoice-case-0/steps/task/artifacts');
const trial = (directory: string) => ({
  harbor_directory: join(directory, 'evidence/harbor/invoice-case-0'),
  scenario_id: 'invoice-case-0',
});

test.skipIf(process.platform === 'win32')(
  'retained documents stay readable while credentials, binary data and symlinks are excluded',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'malm-analysis-document-boundary-'));
    vi.stubEnv('MALM_HOME', home);
    try {
      const fixture = await createJudgeFixture(home);
      const directory = artifactDirectory(fixture.directory);
      await writeFile(join(directory, '.env'), 'EXCLUDED_ENV_FILE_CANARY');
      await writeFile(join(directory, 'image.bin'), Buffer.from('BINARY_FILE_CANARY\0'));
      await writeFile(join(home, 'outside.md'), 'OUTSIDE_RUN_CANARY');
      await symlink(join(home, 'outside.md'), join(directory, 'outside-link.md'));
      await writeFile(
        join(directory, 'schema.json'),
        JSON.stringify({ documentation: `${'Å '.repeat(40000)}LATE_DOCUMENT_MARKER` }),
      );
      const preparation = join(fixture.directory, 'evidence/preparation/invoice-case-0');
      await mkdir(preparation, { recursive: true });
      await writeFile(join(preparation, 'api.md'), 'RETAINED_PREPARATION_DOCUMENT');

      const hashed = await readAnalysisDocuments(fixture.directory, trial(fixture.directory), true);
      const documents = await readAnalysisDocuments(
        fixture.directory,
        trial(fixture.directory),
        true,
        true,
      );
      const byPath = new Map(documents.files.map((file) => [file.path, file]));
      const schema = byPath.get('evidence/harbor/invoice-case-0/steps/task/artifacts/schema.json');
      expect.assert(schema);
      expect({
        status: schema.status,
        lateMarker: schema.text?.includes('LATE_DOCUMENT_MARKER') ?? false,
        hashedTextRetained: hashed.files.find((file) => file.path === schema.path)?.text ?? null,
      }).toStrictEqual({ status: 'available', lateMarker: true, hashedTextRetained: null });
      expect.assert(
        documents.files.some((file) => file.text?.includes('RETAINED_PREPARATION_DOCUMENT')),
      );
      for (const [path, reason] of [
        ['evidence/harbor/invoice-case-0/steps/task/artifacts/.env', 'credential'],
        ['evidence/harbor/invoice-case-0/steps/task/artifacts/image.bin', 'binary'],
        ['evidence/harbor/invoice-case-0/steps/task/artifacts/outside-link.md', 'unreadable'],
      ] as const) {
        expect({ reason: byPath.get(path)?.reason, text: byPath.get(path)?.text }).toStrictEqual({
          reason,
          text: null,
        });
      }
      expect(documents.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(documents.sha256).toBe(hashed.sha256);
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test('an oversized retained document is reported without throwing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'malm-analysis-document-limit-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const path = join(artifactDirectory(fixture.directory), 'huge.txt');
    await writeFile(path, '');
    await truncate(path, 64 * 1024 * 1024 + 1);
    const documents = await readAnalysisDocuments(
      fixture.directory,
      trial(fixture.directory),
      false,
    );
    expect(
      documents.files.find(
        (file) => file.path === 'evidence/harbor/invoice-case-0/steps/task/artifacts/huge.txt',
      )?.reason,
    ).toStrictEqual('size_limit');
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
