import { v4 as randomUUID } from 'uuid';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  gradeSchema,
  reviewAttemptSchema,
  judgeEvidenceManifestSchema,
} from '@malm/eval-contracts';
import { createJudgeFixture, writeReviewFixtureJson } from '../../review/review.fixture.ts';
import { readTrialRecords, saveTrialRecord } from '../../storage/trial-storage.ts';
import { saveGrade } from '../../storage/grade-storage.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';
import { readResults } from '../../results/read-results.ts';

test('local report projection accepts resolved retained version-5 pointers and rejects unresolved citations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'independent-citations-'));
  vi.stubEnv('MALM_HOME', home);
  try {
    const fixture = await createJudgeFixture(home);
    const trial = (await readTrialRecords(fixture.directory))[0];
    expect.assert(trial);
    const scenario = fixture.config.scenarios.find((entry) => entry.id === trial.scenario_id);
    expect.assert(scenario);
    const expectation = scenario.expectations?.[0];
    expect.assert(expectation);
    const requirement = scenario.requirements?.[0];
    expect.assert(requirement);
    const reviewer = fixture.config.agents[0];
    expect.assert(reviewer);
    const harborTrialId = randomUUID();
    await saveTrialRecord(fixture.directory, { ...trial, harbor_trial_id: harborTrialId });
    await rm(join(fixture.directory, 'grades', trial.trial_id, 'original.json'));

    const reviewId = randomUUID();
    const attemptId = randomUUID();
    const snapshotPath = `judgments/${trial.trial_id}/${reviewId}/evidence`;
    const checksPath = `judgments/${trial.trial_id}/executions/${harborTrialId}/checks.json`;
    const attemptPath = `judgments/${trial.trial_id}/${reviewId}/attempts/${attemptId}/attempt.json`;
    const source = { steps: [{ message: 'I1: EUR 100.' }] };
    const sourceText = JSON.stringify(source, null, 2);
    const sourceSha = evidenceDigest(sourceText);
    const manifest = judgeEvidenceManifestSchema.parse({
      version: 2,
      execution_id: fixture.runId,
      trial_id: trial.trial_id,
      limitations: [],
      sources: [
        {
          source_id: 'task.json',
          original: { path: 'task.json' },
          role: 'task',
          status: 'available',
          path: 'task.json',
          format: 'json',
          bytes: Buffer.byteLength(sourceText),
          sha256: sourceSha,
          original_sha256: sourceSha,
          redacted: false,
        },
      ],
    });
    const manifestSha = evidenceDigest(JSON.stringify(manifest, null, 2));
    await writeReviewFixtureJson(fixture.directory, `${snapshotPath}/task.json`, source);
    await writeReviewFixtureJson(fixture.directory, `${snapshotPath}/manifest.json`, manifest);

    const checks = {
      requirements: scenario.requirements,
      findings: [
        {
          requirement_id: requirement.id,
          verdict: 'pass' as const,
          observation: null,
          evidence: [{ path: `${snapshotPath}/task.json` }],
          explanation: 'Synthetic citation control finding.',
        },
      ],
    };
    const frozen = frozenChecksSchema.parse({
      version: 1,
      task_execution_id: harborTrialId,
      task_outcome: 'completed',
      evidence_sha256: manifestSha,
      checks,
      limitations: [],
    });
    const checksSha = evidenceDigest(JSON.stringify(frozen, null, 2));
    await writeReviewFixtureJson(fixture.directory, checksPath, frozen);

    const submitted = {
      expectation_id: expectation.id,
      grade: 'passed' as const,
      explanation: 'Synthetic citation control.',
      limitations: [],
    };
    const createAttempt = (evidence: Array<{ source_id: string; pointer: string; line: null }>) =>
      reviewAttemptSchema.parse({
        version: 5,
        task_execution_id: harborTrialId,
        policy_version: 'independent-v1',
        judgment_id: reviewId,
        attempt_id: attemptId,
        execution_id: fixture.runId,
        trial_id: trial.trial_id,
        expectation_id: expectation.id,
        expectation: expectation.text,
        expectation_sha256: evidenceDigest(expectation.text),
        evidence_sha256: manifestSha,
        prompt_sha256: evidenceDigest('synthetic prompt'),
        schema_sha256: evidenceDigest('synthetic schema'),
        reviewer,
        runtime: { image_id: 'controlled', client_version: 'test', rewardkit_version: '0.2.3' },
        selection: {
          source: 'default',
          position: 0,
          previous_attempt_id: null,
          fallback_reason: null,
          reasoning_effort: null,
        },
        concurrency: { configured: 1, effective: 1 },
        timeout_seconds: 60,
        created_at: '2026-10-18T10:30:00.000Z',
        started_at: '2026-10-18T10:30:01.000Z',
        finished_at: '2026-10-18T10:30:02.000Z',
        usage: {},
        raw_output: '{}',
        logs: 'synthetic',
        status: 'completed',
        judgment: {
          ...submitted,
          evidence,
        },
      });
    const storedGrade = (gradeId: string, createdAt: string, attemptSha: string) =>
      gradeSchema.parse({
        grade_id: gradeId,
        execution_id: fixture.runId,
        trial_id: trial.trial_id,
        created_at: createdAt,
        grader: { name: 'independent-interface-checks', version: '1.0.0' },
        grading_policy: 'independent-v1',
        basis: {
          task_execution_id: harborTrialId,
          task_outcome: 'completed',
          evidence: { path: snapshotPath, sha256: manifestSha },
          checks: { path: checksPath, sha256: checksSha },
        },
        checks,
        reviews: [
          {
            expectation_id: expectation.id,
            expectation: expectation.text,
            explanation: submitted.explanation,
            grade: submitted.grade,
            supporting_interaction: null,
            evidence: [],
            attribution: 'independent_judge',
            judgment: {
              path: attemptPath,
              sha256: attemptSha,
              judgment_id: reviewId,
              attempt_id: attemptId,
            },
          },
        ],
        limitations: [],
      });

    const resolved = createAttempt([
      { source_id: 'task.json', pointer: '/steps/0/message', line: null },
    ]);
    await writeReviewFixtureJson(fixture.directory, attemptPath, resolved);
    const control = storedGrade(
      randomUUID(),
      '2026-10-18T10:31:00.000Z',
      evidenceDigest(JSON.stringify(resolved, null, 2)),
    );
    await saveGrade(fixture.directory, control);
    const readTrial = async () => {
      const results = await readResults(fixture.config.evaluation_id, {
        execution_id: fixture.runId,
      });
      return results.executions[0]?.trials.find((entry) => entry.trial.trial_id === trial.trial_id);
    };
    const projected = await readTrial();
    expect(projected?.grade).toStrictEqual(control);
    expect(projected?.result).toBe('passed');

    const unresolved = createAttempt([
      { source_id: 'task.json', pointer: '/steps/1/message', line: null },
    ]);
    await writeReviewFixtureJson(fixture.directory, attemptPath, unresolved);
    const rejected = storedGrade(
      randomUUID(),
      '2026-10-18T10:32:00.000Z',
      evidenceDigest(JSON.stringify(unresolved, null, 2)),
    );
    await saveGrade(fixture.directory, rejected);
    const after = await readTrial();
    expect({ grade: after?.grade, result: after?.result }).toStrictEqual({
      grade: null,
      result: 'not_graded',
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
