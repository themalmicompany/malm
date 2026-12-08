import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { parseJson } from '@malm/contracts';
import { controllerRuntimeGroupId, gradeSchema } from '@malm/eval-contracts';
import { evaluationResults } from '../../results/artifacts/evaluation/evaluation-results.fixture.ts';
import { toEvaluationResultsArtifact } from '../../results/artifacts/evaluation/evaluation-results.ts';
import { CaptureError } from './capture.schema.ts';
import { collectTrialCheckpoint } from './collect.ts';
import { digest } from './files.ts';
import {
  attemptFixture,
  executionId,
  evaluationId,
  frozen,
  harbor,
  harborTrialId,
  json,
  matrix,
  otherTrialId,
  recordPath,
  removeFixture,
  runRecord,
  scope,
  selection,
  spoolContents,
  trialId,
  trialRecord,
} from './collect.fixture.ts';

const roots: string[] = [];
const fixture = async (...args: Parameters<typeof attemptFixture>) => {
  const attempt = await attemptFixture(...args);
  roots.push(attempt.root);
  return attempt;
};
type Attempt = Awaited<ReturnType<typeof fixture>>;
const failure = (...args: ConstructorParameters<typeof CaptureError>) => new CaptureError(...args);
const revision = '83000000-0000-4000-8000-0000000000a1';
const prefix = `results/revisions/${revision}`;
const recoveryPath = `trials/${trialId}/attempts/1/recovery.json`;
const olderGrade = '83000000-0000-4000-8000-0000000000b1';
const newerGrade = '83000000-0000-4000-8000-0000000000b2';
const paths = (captured: Awaited<ReturnType<typeof collectTrialCheckpoint>>) =>
  captured.manifest.files.map((file) => file.path);

afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeFixture));
});

const grade = (gradeId: string, createdAt: string, overrides: Record<string, unknown> = {}) =>
  gradeSchema.parse({
    grade_id: gradeId,
    execution_id: executionId,
    trial_id: trialId,
    created_at: createdAt,
    grader: { name: 'fixture', version: '1' },
    grading_policy: 'independent-v1',
    basis: { task_execution_id: null, task_outcome: null, evidence: null, checks: null },
    checks: { requirements: frozen.scenarios[0]?.requirements, findings: [] },
    reviews: [],
    limitations: [],
    ...overrides,
  });

/** A completed attempt with two grades for its task execution and one for another. */
const completedAttempt = async () => {
  const attempt = await fixture('completed');
  await attempt.write(recordPath, json(trialRecord({ status: 'completed', reason: undefined })));
  await attempt.write(
    `grades/${trialId}/${olderGrade}.json`,
    json(grade(olderGrade, '2026-12-01T10:01:00.000Z')),
  );
  await attempt.write(
    `grades/${trialId}/${newerGrade}.json`,
    json(grade(newerGrade, '2026-12-01T10:02:00.000Z')),
  );
  const elsewhere = '83000000-0000-4000-8000-0000000000b3';
  await attempt.write(
    `grades/${trialId}/${elsewhere}.json`,
    json(
      grade(elsewhere, '2026-12-01T10:03:00.000Z', {
        basis: {
          task_execution_id: harborTrialId,
          task_outcome: null,
          evidence: null,
          checks: null,
        },
      }),
    ),
  );
  await attempt.write(`grades/${trialId}/notes.txt`, 'not a grade');
  return attempt;
};

const resultsArtifact = (execution = executionId) => {
  const artifact = toEvaluationResultsArtifact(evaluationResults(), '2026-12-01T10:06:00.000Z');
  return {
    ...artifact,
    evaluation_id: evaluationId,
    execution: { ...artifact.execution, execution_id: execution },
  };
};

/** Publishes one result revision; `files` lists the manifest entries to write and declare. */
const publishResult = async (
  attempt: Attempt,
  files: Record<string, Buffer>,
  manifest: Record<string, unknown> = {},
) => {
  for (const [path, body] of Object.entries(files)) {
    await attempt.write(`${prefix}/${path}`, body);
  }
  await attempt.write('results/current.json', json({ revision }));
  await attempt.write(
    `${prefix}/manifest.json`,
    json({
      revision,
      execution_id: executionId,
      trials: [{ trial_id: trialId, attempt: 1, grade_id: olderGrade }],
      files: Object.entries(files).map(([path, body]) => ({ path, sha256: digest(body) })),
      ...manifest,
    }),
  );
};
const reportFiles = () => ({
  'report.html': Buffer.from('<html></html>'),
  'results.json': json(resultsArtifact()),
});

describe.skipIf(process.platform !== 'linux')('trial checkpoint grades and results', () => {
  test('a completed attempt keeps only its newest grade for the task execution', async () => {
    const attempt = await completedAttempt();
    const captured = await collectTrialCheckpoint(attempt.collection);
    expect({
      grade: captured.manifest.attempts[0]?.grade,
      files: paths(captured),
    }).toStrictEqual({
      grade: `grades/${trialId}/${newerGrade}.json`,
      files: ['execution.json', `grades/${trialId}/${newerGrade}.json`, recoveryPath, recordPath],
    });
  });

  test('a completed attempt without a grade is incomplete', async () => {
    const attempt = await fixture('completed');
    await attempt.write(recordPath, json(trialRecord({ status: 'completed', reason: undefined })));
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'trial'),
    );
  });

  test.each([
    [
      'is named for another grade',
      `grades/${trialId}/${newerGrade}.json`,
      grade(olderGrade, '2026-12-01T10:04:00.000Z'),
    ],
    [
      'checks other requirements',
      `grades/${trialId}/${newerGrade}.json`,
      grade(newerGrade, '2026-12-01T10:02:00.000Z', {
        checks: {
          requirements: [
            { id: 'other', kind: 'file', path: '/workspace/other', expect: { exists: true } },
          ],
          findings: [],
        },
      }),
    ],
  ])('a grade that %s is refused', async (_name, path, body) => {
    const attempt = await completedAttempt();
    await attempt.write(path, json(body));
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'trial'),
    );
  });

  test.each([
    ['another scenario', { scenario_id: 'scenario-1' }],
    ['a foreign harbor directory', { harbor_directory: '/var/lib/elsewhere' }],
  ])('a trial record naming %s is refused', async (_name, change) => {
    const attempt = await fixture();
    await attempt.write(recordPath, json(trialRecord(change)));
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'trial'),
    );
  });

  test('a missing trial record is incomplete', async () => {
    const attempt = await fixture();
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'trial'),
    );
  });

  test('raw diagnostics keep harbor files without secrets and name the task failure', async () => {
    const attempt = await fixture();
    const secret = 'sk-fixture-secret';
    await attempt.write(
      recordPath,
      json(
        trialRecord({
          harbor_trial_id: harborTrialId,
          harbor_directory: join(attempt.directory, harbor),
        }),
      ),
    );
    await attempt.write(`${harbor}/trial.log`, `token ${secret}`);
    await attempt.write(`${harbor}/kubernetes-launch.json`, '{}');
    await attempt.write(
      `${harbor}/steps/task/malm-outcome.json`,
      JSON.stringify({
        version: 1,
        execution_id: executionId,
        trial_id: trialId,
        task_execution_id: harborTrialId,
        task_finished_at: '2026-12-01T10:04:00.000Z',
        outcome: 'failed',
        capture_gaps: [],
        step_result: {
          step_name: 'task',
          agent_result: null,
          verifier_result: null,
          exception_info: {
            exception_type: 'NetworkConnectionError',
            exception_message: 'connect ECONNREFUSED',
            exception_traceback: '',
            occurred_at: '2026-12-01T10:04:00.000Z',
          },
          agent_execution: null,
          verifier: null,
        },
      }),
    );
    const captured = await collectTrialCheckpoint({ ...attempt.collection, secrets: [secret] });
    expect({
      failure: captured.manifest.attempts[0]?.failure?.code,
      files: paths(captured).filter((path) => path.startsWith(harbor)),
    }).toStrictEqual({
      failure: 'TRIAL_TASK_EXECUTION_FAILED',
      files: [`${harbor}/kubernetes-launch.json`, `${harbor}/steps/task/malm-outcome.json`],
    });
  });

  test('unknown redaction values keep every harbor diagnostic out', async () => {
    const attempt = await fixture();
    await attempt.write('execution.json', json(runRecord({ redaction_sha256: ['f'.repeat(64)] })));
    await attempt.write(
      recordPath,
      json(trialRecord({ harbor_directory: join(attempt.directory, harbor) })),
    );
    await attempt.write(`${harbor}/kubernetes-launch.json`, '{}');
    const captured = await collectTrialCheckpoint(attempt.collection);
    expect({ raw: captured.raw_diagnostics, files: paths(captured) }).toStrictEqual({
      raw: 'omitted_missing_redaction_values',
      files: ['execution.json', recordPath],
    });
  });

  test('a grade citing frozen evidence without its review state fails during grading', async () => {
    const attempt = await fixture();
    await attempt.write(recordPath, json(trialRecord({ harbor_trial_id: harborTrialId })));
    await attempt.write(
      `grades/${trialId}/${newerGrade}.json`,
      json(
        grade(newerGrade, '2026-12-01T10:02:00.000Z', {
          basis: {
            task_execution_id: harborTrialId,
            task_outcome: 'failed',
            evidence: { path: `judgments/${trialId}/evidence`, sha256: 'a'.repeat(64) },
            checks: null,
          },
        }),
      ),
    );
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'grading'),
    );
  });

  test('an unreadable task handoff fails during recovery', async () => {
    const attempt = await fixture();
    await attempt.write(recordPath, json(trialRecord()));
    await mkdir(join(attempt.directory, harbor, 'steps/task/malm-outcome.json'), {
      recursive: true,
    });
    await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
      failure('TRIAL_CHECKPOINT_INCOMPLETE', 'recovery'),
    );
  });

  test('a published result keeps its report files and pins the grade it names', async () => {
    const attempt = await completedAttempt();
    await publishResult(attempt, reportFiles());
    await attempt.write(`${prefix}/report-state.json`, '{}');
    const captured = await collectTrialCheckpoint(attempt.collection);
    expect({
      grade: captured.manifest.attempts[0]?.grade,
      files: paths(captured),
    }).toStrictEqual({
      grade: `grades/${trialId}/${olderGrade}.json`,
      files: [
        'execution.json',
        `grades/${trialId}/${olderGrade}.json`,
        'results/current.json',
        `${prefix}/manifest.json`,
        `${prefix}/report-state.json`,
        `${prefix}/report.html`,
        `${prefix}/results.json`,
        recoveryPath,
        recordPath,
      ],
    });
  });

  test.each([
    {
      name: 'an undeclared file kind',
      files: { ...reportFiles(), 'notes.txt': Buffer.from('x') },
      manifest: {},
      code: 'TRIAL_CHECKPOINT_SCOPE_INVALID',
      phase: 'result',
    },
    {
      name: 'no report',
      files: { 'results.json': json(resultsArtifact()) },
      manifest: {},
      code: 'TRIAL_CHECKPOINT_INCOMPLETE',
      phase: 'result',
    },
    {
      name: 'another revision',
      files: reportFiles(),
      manifest: { revision: '83000000-0000-4000-8000-0000000000a2' },
      code: 'TRIAL_CHECKPOINT_SCOPE_INVALID',
      phase: 'result',
    },
    {
      name: 'results of another execution',
      files: { ...reportFiles(), 'results.json': json(resultsArtifact(evaluationId)) },
      manifest: {},
      code: 'TRIAL_CHECKPOINT_SCOPE_INVALID',
      phase: 'result',
    },
    {
      name: 'another attempt',
      files: reportFiles(),
      manifest: { trials: [{ trial_id: trialId, attempt: 2, grade_id: olderGrade }] },
      code: 'TRIAL_CHECKPOINT_SCOPE_INVALID',
      phase: 'trial',
    },
    {
      name: 'a missing grade',
      files: reportFiles(),
      manifest: { trials: [{ trial_id: trialId, attempt: 1, grade_id: revision }] },
      code: 'TRIAL_CHECKPOINT_INCOMPLETE',
      phase: 'trial',
    },
  ] as const)(
    'a result manifest with $name is refused',
    async ({ files, manifest, code, phase }) => {
      const attempt = await completedAttempt();
      await publishResult(attempt, files, manifest);
      await expect(collectTrialCheckpoint(attempt.collection)).rejects.toStrictEqual(
        failure(code, phase),
      );
    },
  );
});

describe.skipIf(process.platform !== 'linux')('runtime group checkpoints', () => {
  const group = [scope(trialId), scope(otherTrialId)];
  const groupAttempt = async () => {
    const attempt = await fixture('unknown');
    const directory = join(
      attempt.controllerDirectory,
      'groups',
      executionId,
      controllerRuntimeGroupId(group),
      'runtime',
      'run',
    );
    const write = (path: string, body: Buffer | string) => attempt.write(path, body, directory);
    await write('execution.json', json(runRecord({ selected_trial_ids: [trialId, otherTrialId] })));
    await write(recordPath, json(trialRecord()));
    return {
      ...attempt,
      write,
      collection: { ...attempt.collection, directory, runtime_group: group },
    };
  };

  test('a member keeps its own execution view and trace only', async () => {
    const attempt = await groupAttempt();
    const trace = Buffer.from('{"trace":"own"}');
    const other = Buffer.from('{"trace":"other"}');
    await attempt.write(`${prefix}/traces/${trialId}.json`, trace);
    await attempt.write(`${prefix}/traces/${otherTrialId}.json`, other);
    await attempt.write('results/current.json', json({ revision }));
    await attempt.write(
      `${prefix}/manifest.json`,
      json({
        revision,
        execution_id: executionId,
        trials: [],
        files: [
          { path: `traces/${trialId}.json`, sha256: digest(trace) },
          { path: `traces/${otherTrialId}.json`, sha256: digest(other) },
        ],
      }),
    );
    const captured = await collectTrialCheckpoint(attempt.collection);
    const view = parseJson(await readFile(join(attempt.spool, 'files', 'execution.json'), 'utf8'));
    const expected = runRecord({ status: 'running', trials: [matrix[0]], finished_at: undefined });
    expect({ files: paths(captured), view }).toStrictEqual({
      files: ['execution.json', `${prefix}/traces/${trialId}.json`, recordPath],
      view: parseJson(json(expected).toString('utf8')),
    });
    expect(Object.keys(await spoolContents(attempt.spool)).sort()).toStrictEqual([
      'files/execution.json',
      `files/${prefix}/traces/${trialId}.json`,
      `files/${recordPath}`,
      'manifest.json',
    ]);
  });

  test('a member whose selection is another trial is refused', async () => {
    const attempt = await groupAttempt();
    await expect(
      collectTrialCheckpoint({
        ...attempt.collection,
        selected_trials: [selection(1)],
      }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'execution'));
  });

  test('a completed member whose trial did not complete is refused', async () => {
    const attempt = await groupAttempt();
    await expect(
      collectTrialCheckpoint({
        ...attempt.collection,
        identity: { ...attempt.collection.identity, status: 'completed' },
      }),
    ).rejects.toStrictEqual(failure('TRIAL_CHECKPOINT_SCOPE_INVALID', 'trial'));
  });
});
