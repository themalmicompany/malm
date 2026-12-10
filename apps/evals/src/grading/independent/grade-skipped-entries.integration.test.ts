import { v4 as randomUUID } from 'uuid';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { automaticJudgmentStateSchema, runRecordSchema } from '@malm/eval-contracts';
import { createJudgeFixture, writeReviewFixtureJson } from '../../review/review.fixture.ts';
import { createAutomaticJudgeCoordinator } from '../../review/automatic/coordinate-run.ts';
import { readTrialRecords, saveTrialRecord } from '../../storage/trial-storage.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';

const paths = ['.claude/skills/eval/SKILL.md', '.agents/skills/eval/SKILL.md', 'providers.md'];

/**
 * Freeze file checks through the automatic review queue for a workspace copy laid out as
 * the Kubernetes download writes it: `.claude/skills` was a symlink, so only its target
 * was copied and the skip is recorded beside the copy.
 */
const freezeFileChecks = async (skipRecord: string) => {
  const home = await mkdtemp(join(tmpdir(), 'independent-skipped-'));
  vi.stubEnv('MALM_HOME', home);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await createJudgeFixture(home);
  const config = structuredClone(fixture.config);
  const scenario = config.scenarios[0];
  expect.assert(scenario);
  scenario.expectations = [];
  scenario.requirements = paths.map((path, index) => ({
    id: `file-${String(index)}`,
    kind: 'file',
    path,
    expect: { exists: true },
  }));
  const record = runRecordSchema.parse({
    ...fixture.run,
    config,
    grading_policy: 'independent-v1',
    status: 'running',
  });
  await writeReviewFixtureJson(fixture.directory, 'execution.json', record);
  const trial = (await readTrialRecords(fixture.directory))[0];
  expect.assert(trial?.harbor_directory);
  trial.harbor_trial_id = randomUUID();
  trial.status = 'completed';
  await saveTrialRecord(fixture.directory, trial);
  const artifacts = join(trial.harbor_directory, 'steps/task/artifacts');
  await writeReviewFixtureJson(trial.harbor_directory, 'steps/task/artifacts/manifest.json', [
    {
      source: '/workspace',
      destination: 'artifacts/workspace',
      type: 'directory',
      status: 'ok',
      service: null,
    },
  ]);
  await mkdir(join(artifacts, 'workspace/.agents/skills/eval'), { recursive: true });
  await mkdir(join(artifacts, 'workspace/.claude'), { recursive: true });
  await writeFile(join(artifacts, 'workspace/.agents/skills/eval/SKILL.md'), 'skill');
  await writeFile(join(artifacts, 'workspace.skipped.json'), skipRecord);
  const coordinator = createAutomaticJudgeCoordinator({
    run: { directory: fixture.directory, record },
    concurrency: 2,
    environment: { JUDGE_TEST_KEY: 'fixture-only' },
    capture: () => Promise.resolve(),
  });
  await coordinator.handleRequest(
    {
      event: 'task_evidence_ready',
      harbor_trial_id: trial.harbor_trial_id,
      timestamp: new Date().toISOString(),
      outcome: 'completed',
      step_result: { step_name: 'task' },
    },
    randomUUID(),
  );
  expect(await coordinator.settle()).toStrictEqual([]);
  const state = automaticJudgmentStateSchema.parse(
    parseJson(
      await readFile(
        join(
          fixture.directory,
          'judgments',
          trial.trial_id,
          'executions',
          trial.harbor_trial_id,
          'state.json',
        ),
        'utf8',
      ),
    ),
  );
  expect.assert(state.checks);
  return frozenChecksSchema
    .parse(parseJson(await readFile(join(fixture.directory, state.checks.path), 'utf8')))
    .checks.findings.map((finding) => ({
      observation: finding.observation,
      verdict: finding.verdict,
    }));
};

const unknown = (path: string) => ({
  observation: { path, exists: null, bytes: null, sha256: null },
  verdict: 'ungradable',
});

test('a path through a skipped symlink stays unknown while real paths still grade', async () => {
  expect(await freezeFileChecks('[".claude/skills"]')).toStrictEqual([
    unknown('.claude/skills/eval/SKILL.md'),
    {
      observation: {
        path: '.agents/skills/eval/SKILL.md',
        exists: true,
        bytes: 5,
        sha256: '9c53c074d7ac6a2728b638ac1f376c5fa9eb8f71603017c3ea638c2fd40548df',
      },
      verdict: 'pass',
    },
    {
      observation: { path: 'providers.md', exists: false, bytes: null, sha256: null },
      verdict: 'fail',
    },
  ]);
});

test('an unreadable skip record leaves every missing path unknown', async () => {
  expect(await freezeFileChecks('not json')).toStrictEqual([
    unknown('.claude/skills/eval/SKILL.md'),
    {
      observation: {
        path: '.agents/skills/eval/SKILL.md',
        exists: true,
        bytes: 5,
        sha256: '9c53c074d7ac6a2728b638ac1f376c5fa9eb8f71603017c3ea638c2fd40548df',
      },
      verdict: 'pass',
    },
    unknown('providers.md'),
  ]);
});
