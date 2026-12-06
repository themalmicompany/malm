import { expect, test, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import { reviewAttemptSchema, judgeEvidenceManifestSchema } from '@malm/eval-contracts';
import { selectSavedReviews } from '../grading/review/select-reviews.ts';
import { executeReviews } from './review-saved-trials.ts';
import {
  validateIndependentReview,
  validateReviewAgainstManifest,
  verifyReviewEvidence,
} from '../grading/review/validate-review.ts';
import { evidenceDigest } from '../evidence/review/package-evidence.ts';
import { createJudgeFixture } from './review.fixture.ts';

const runtime = {
  image_id: 'controlled-backend',
  client_version: 'test',
  rewardkit_version: '0.2.3' as const,
};

test('saved evidence crosses the bounded runner and citation boundary without rewriting official records', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-integration-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const candidateCredential = 'opaque-candidate-credential';
    const legitimateId = 'a'.repeat(40);
    await writeFile(
      join(fixture.directory, 'evidence/harbor/invoice-case-0/steps/task/agent/context.json'),
      JSON.stringify({ value: candidateCredential, id: legitimateId }),
    );
    const original = await readFile(join(fixture.directory, 'execution.json'));
    const selected = await selectSavedReviews(fixture.runId);
    let active = 0;
    let peak = 0;
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential', ACCESS: candidateCredential },
      runtime,
      execute: async ({ snapshot, reviewer, schema }) => {
        expect(schema).toMatchObject({
          properties: {
            evidence: {
              minItems: 1,
              items: { properties: { pointer: { type: 'null' }, line: { type: 'integer' } } },
            },
          },
        });
        active++;
        peak = Math.max(peak, active);
        const index = calls++;
        const manifest = judgeEvidenceManifestSchema.parse(
          parseJson(await readFile(join(snapshot, 'manifest.json'), 'utf8')),
        );
        const source = manifest.sources.find((item) => item.role === 'trajectory');
        expect.assert(source);
        const context = manifest.sources.find((item) =>
          item.original.path.endsWith('/context.json'),
        );
        if (context?.status === 'available') {
          expect(parseJson(await readFile(join(snapshot, context.path), 'utf8'))).toStrictEqual({
            value: '[REDACTED]',
            id: legitimateId,
          });
        }
        expect.assert(
          !(await readFile(join(snapshot, 'timeline.jsonl'), 'utf8')).includes('debrief'),
        );
        await new Promise((resolve) => setTimeout(resolve, index % 2 ? 5 : 25));
        active--;
        if (reviewer.model === 'claude-opus-5-5') {
          return {
            status: 'error',
            output: '',
            usage: { requests: 1 },
            logs: [],
            error: 'Controlled model unavailable',
          };
        }
        return {
          status: 'completed',
          output:
            manifest.trial_id === 'scenario-1-coding-agent-0-repeat-1'
              ? '{malformed'
              : JSON.stringify({
                  expectation_id: 'invoice-status',
                  grade: 'passed',
                  explanation: 'Controlled integration response, not a semantic accuracy test.',
                  evidence: [{ source_id: source.source_id, pointer: null, line: 1 }],
                  limitations: [],
                }),
          usage: { requests: 1 },
          logs: [],
          error: null,
        };
      },
    });
    expect({
      calls,
      peak,
      active,
      total: result.attempts.length,
      status: result.status,
      concurrency: result.concurrency,
      outcomes: result.attempts.map((attempt) => attempt.status).sort(),
      usage: result.attempts.map((attempt) => attempt.usage),
    }).toStrictEqual({
      calls: 13,
      peak: 2,
      active: 0,
      total: 13,
      status: 'error',
      concurrency: { configured: 2, effective: 2 },
      outcomes: [
        ...Array.from({ length: 5 }, () => 'completed'),
        ...Array.from({ length: 8 }, () => 'error'),
      ],
      usage: Array.from({ length: 13 }, () => ({ requests: 1 })),
    });
    expect(await readFile(join(fixture.directory, 'execution.json'))).toStrictEqual(original);
    for (const resultAttempt of result.attempts) {
      const saved = reviewAttemptSchema.parse(
        parseJson(await readFile(join(fixture.directory, resultAttempt.path), 'utf8')),
      );
      const { path: _path, ...expected } = resultAttempt;
      expect.assert(_path.endsWith('attempt.json'));
      expect(saved).toStrictEqual(expected);
      const directory = join(fixture.directory, resultAttempt.path, '..');
      expect({
        prompt: evidenceDigest(await readFile(join(directory, 'prompt.md'))),
        schema: evidenceDigest(await readFile(join(directory, 'schema.json'))),
      }).toStrictEqual({ prompt: saved.prompt_sha256, schema: saved.schema_sha256 });
      expect(
        parseJson(
          await readFile(
            join(fixture.directory, 'grades', saved.trial_id, 'original.json'),
            'utf8',
          ),
        ),
      ).toStrictEqual({ preserved: 'official grade must remain unchanged' });
    }
    const completed = result.attempts.find((attempt) => attempt.status === 'completed');
    expect.assert(completed?.status === 'completed');
    const snapshot = join(
      fixture.directory,
      'judgments',
      completed.trial_id,
      completed.judgment_id,
      'evidence',
    );
    const invalid = {
      ...completed.judgment,
      evidence: [{ source_id: 'invented', pointer: null, line: 1 }],
    };
    const lineReview = {
      ...completed.judgment,
      evidence: [{ source_id: 'task.json', pointer: null, line: 1 }],
    };
    expect(
      await validateIndependentReview(
        JSON.stringify(lineReview),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      ),
    ).toStrictEqual(lineReview);
    await expect(
      validateIndependentReview(
        JSON.stringify({
          ...lineReview,
          evidence: [{ source_id: 'task.json', pointer: '/id', line: null }],
        }),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      ),
    ).rejects.toThrow(/expected null/u);
    await expect(
      validateIndependentReview(
        JSON.stringify({ ...lineReview, evidence: [] }),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      ),
    ).rejects.toThrow(/Too small/u);
    const manifest = await verifyReviewEvidence(snapshot, completed.evidence_sha256);
    const retainedPointer = {
      ...completed.judgment,
      evidence: [{ source_id: 'task.json', pointer: '/id', line: null }],
    };
    expect(
      await validateReviewAgainstManifest(
        JSON.stringify(retainedPointer),
        'invoice-status',
        snapshot,
        manifest,
      ),
    ).toStrictEqual(retainedPointer);
    await expect(
      validateIndependentReview(
        JSON.stringify({
          ...lineReview,
          evidence: [{ source_id: 'task.json', pointer: null, line: 100000 }],
        }),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      ),
    ).rejects.toThrow(/line does not exist/u);
    await expect(
      validateIndependentReview(
        JSON.stringify(invalid),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      ),
    ).rejects.toThrow(/unknown or unavailable/u);
    await expect(
      validateIndependentReview(
        JSON.stringify({ ...completed.judgment, expectation_id: 'wrong' }),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      ),
    ).rejects.toThrow(/different expectation/u);
    const validate = (value: object) =>
      validateIndependentReview(
        JSON.stringify(value),
        'invoice-status',
        snapshot,
        completed.evidence_sha256,
      );
    const failed = {
      ...completed.judgment,
      grade: 'failed',
      explanation: 'The amount is wrong.',
    };
    expect(await validate(failed)).toStrictEqual(failed);
    await expect(validate({ ...failed, failure_basis: 'copied clause' })).rejects.toThrow(
      /Unrecognized key/u,
    );
    await expect(validate({ ...failed, grade: 'ungradable', limitations: [] })).rejects.toThrow(
      /identify its limitation/u,
    );
    const taskPath = join(snapshot, 'task.json');
    const task = await readFile(taskPath);
    await writeFile(taskPath, Buffer.concat([task, Buffer.from('\n')]));
    await expect(validate(failed)).rejects.toThrow(/changed after snapshot publication/u);
    await writeFile(taskPath, task);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

test('cancellation preserves the first completed judgment and never launches pending reviews', async () => {
  const home = await mkdtemp(join(tmpdir(), 'review-cancel-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const selected = await selectSavedReviews(fixture.runId, {
      codingAgent: 'claude',
      model: 'fixture-model',
      config: { ...fixture.config, settings: { repetitions: 1, concurrency: 1 } },
    });
    const controller = new AbortController();
    let calls = 0;
    const result = await executeReviews(selected, {
      environment: { JUDGE_TEST_KEY: 'fixture-credential' },
      runtime,
      signal: controller.signal,
      onAttempt: (attempt) => {
        if (attempt.status === 'completed') {
          controller.abort();
        }
        return Promise.resolve();
      },
      execute: () => {
        calls++;
        return Promise.resolve({
          status: 'completed',
          output: JSON.stringify({
            expectation_id: 'invoice-status',
            grade: 'ungradable',
            explanation: 'Controlled unavailable evidence.',
            evidence: [{ source_id: 'task.json', pointer: null, line: 1 }],
            limitations: ['Controlled fixture gap.'],
          }),
          usage: {},
          logs: [],
          error: null,
        });
      },
    });
    expect({
      calls,
      status: result.status,
      states: result.attempts.map((attempt) => attempt.status),
    }).toStrictEqual({
      calls: 1,
      status: 'cancelled',
      states: ['completed', 'cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled'],
    });
    expect((await readdir(fixture.directory)).includes('execution.lock')).toStrictEqual(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
