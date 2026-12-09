import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { ObjectStoreError, objectChunkSchema, sha256 } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import { analysisCheckpointSchema } from '@malm/eval-contracts';
import { publishAnalysisOutput } from '../../../apps/api/src/evals/analysis/controller/output.ts';
import { analysisFixture } from './analysis.fixture.ts';

vi.mock('../../../apps/api/src/evals/executions/controller/capture/files.ts', () => ({
  openCaptureFile: (directory: string, path: string) => open(join(directory, path), 'r'),
}));
vi.mock('../../../apps/api/src/evals/executions/controller/state.ts', () => {
  const facts = new Map<string, unknown>();
  return {
    optionalControllerFact: (path: string) => Promise.resolve(facts.get(path) ?? null),
    saveControllerFact: (path: string, value: unknown) => {
      facts.set(path, value);
      return Promise.resolve();
    },
  };
});

test('publication resumes after a lost seal acknowledgement and stores the exact manifest bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-analysis-publication-'));
  try {
    const fixture = await analysisFixture(join(directory, 'fixture'));
    const files = await Promise.all(
      ['analysis.json', 'report.html'].map(async (path) => {
        const bytes = Buffer.from(path);
        await writeFile(join(directory, path), bytes);
        return { path, bytes: bytes.length, sha256: sha256(bytes) };
      }),
    );
    const manifest = analysisCheckpointSchema.parse({
      protocol: 'evaluation_analysis_v1',
      org_id: fixture.org,
      evaluation_id: fixture.evaluation,
      execution_id: fixture.execution,
      analysis_id: fixture.input.analysis_id,
      source_request_id: fixture.source.manifest.request_id,
      source_sha256: fixture.source.checkpoint.sha256,
      input_sha256: 'b'.repeat(64),
      settings_sha256: fixture.input.settings_sha256,
      status: 'completed',
      files,
    });
    const objects = new Map<string, Buffer>();
    const verify: ObjectStore['verify'] = (ref) => {
      const bytes = objects.get(ref.key);
      if (!bytes) {
        return Promise.reject(new ObjectStoreError('object_not_found'));
      }
      expect({ bytes: bytes.length, sha256: sha256(bytes) }).toStrictEqual({
        bytes: ref.bytes,
        sha256: ref.sha256,
      });
      return Promise.resolve(ref);
    };
    const writeStaging = vi.fn<ObjectStore['writeStaging']>(async (ref, source) => {
      const chunks: Buffer[] = [];
      for await (const chunk of source) {
        chunks.push(Buffer.from(objectChunkSchema.parse(chunk)));
      }
      objects.set(ref.key, Buffer.concat(chunks));
      return verify(ref);
    });
    const seal = vi.fn<ObjectStore['seal']>(async (ref, staged) => {
      const bytes = objects.get(staged);
      expect.assert(bytes);
      objects.set(ref.key, bytes);
      await verify(ref);
      if (ref.sha256 === files[1]?.sha256) {
        throw new Error('Lost seal acknowledgement');
      }
      return ref;
    });
    const store: ObjectStore = {
      verify,
      writeStaging,
      seal,
      deleteStaging: () => Promise.resolve(),
      putJson: (ref, value) => {
        const body = Buffer.from(JSON.stringify(value));
        objects.set(ref.key, body);
        return Promise.resolve({ ...ref, bytes: body.length, sha256: sha256(body) });
      },
      readJson: vi.fn(),
      readVerified: vi.fn(),
      close: vi.fn(),
    };
    const grant = vi.fn(() => Promise.resolve());
    const prefix = 'fixture/analysis';
    const signal = new AbortController().signal;
    const publish = (resuming: boolean) =>
      publishAnalysisOutput({
        store,
        bucket: 'fixture',
        root: directory,
        prefix,
        output: { directory, manifest },
        grant,
        resuming,
        signal,
      });
    await expect(publish(false)).rejects.toThrow('Lost seal acknowledgement');
    grant.mockClear();
    const ref = await publish(true);
    await verify({ bucket: 'fixture', ...ref });
    expect(writeStaging).toHaveBeenCalledTimes(2);
    expect(seal).toHaveBeenCalledTimes(2);
    expect(grant.mock.calls).toStrictEqual([
      [files[1]?.bytes, 1],
      [ref.bytes, 1],
      [ref.bytes * 2, 2],
    ]);
    grant.mockClear();
    await expect(publish(true)).resolves.toStrictEqual(ref);
    expect(grant).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
