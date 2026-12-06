import { readFile } from 'node:fs/promises';
import { dirname, basename } from 'node:path';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { frozenChecksSchema } from '../../grading/independent/frozen-checks.schema.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { parseJson } from '@malm/contracts';
import {
  type automaticJudgmentStateSchema,
  independentJudgmentSubmissionSchema,
} from '@malm/eval-contracts';
import { loadAssignedTrials } from '../../grading/assigned/selection.ts';
import { readAutomaticJudgeState } from '../../storage/review/read-automatic-state.ts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { verifyReviewEvidence } from '../../grading/review/validate-review.ts';
import { renderReviewPrompt } from '../../grading/review/render-prompt.ts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';
import type { selectSavedReviews } from '../../grading/review/select-reviews.ts';
import type { prepareReviewEvidence } from '../prepare-review-evidence.ts';
import { assignedReviewSchema, type AssignedReview } from './assignment.schema.ts';

export const prepareAssignedReviews = async (
  directory: string,
  input: AssignedReview,
  signal?: AbortSignal,
) => {
  const work = assignedReviewSchema.parse(input);
  const { run, selected } = await loadAssignedTrials(
    directory,
    {
      execution_id: work.execution_id,
      execution_sha256: work.execution_sha256,
      trials: work.trials.map((trial) => ({
        trial_id: trial.trial_id,
        attempt: trial.attempt,
        trial_sha256: trial.trial_sha256,
        grade_id: trial.grade_id,
        created_at: trial.created_at,
      })),
    },
    signal,
  );
  const selection: Awaited<ReturnType<typeof selectSavedReviews>> = {
    directory,
    record: run,
    config: { ...run.config, env: run.config.env ?? {} },
    reviews: [],
    concurrency: 1,
  };
  const prepared: Awaited<ReturnType<typeof prepareReviewEvidence>> = [];
  const states = new Map<
    string,
    { path: string; data: z.infer<typeof automaticJudgmentStateSchema> }
  >();
  const schema = z.toJSONSchema(independentJudgmentSubmissionSchema, { target: 'draft-7' });
  const schemaBody = JSON.stringify(schema, null, 2);
  const skill = await readFile(evaluationRuntimeFile('grading/review/review-skill.md'), 'utf8');
  for (const { trial } of selected) {
    signal?.throwIfAborted();
    const assigned = work.trials.find((entry) => entry.trial_id === trial.trial_id);
    const scenario = run.config.scenarios.find((entry) => entry.id === trial.scenario_id);
    const reviewer = run.config.agents[trial.coding_agent_index];
    if (!assigned || !scenario || !reviewer) {
      throw new Error('Assigned reviews require exact saved trials and a supported reviewer.');
    }
    const source = await readAutomaticJudgeState(directory, run, trial, assigned.source_state);
    if (source.status !== 'available' || !source.data.checks || !source.data.snapshot) {
      throw new Error(
        'Assigned reviews require a verified sealed task snapshot and frozen checks.',
      );
    }
    if (!trial.harbor_trial_id) {
      throw new Error('Assigned reviews require a native task execution.');
    }
    const checkBytes = await readFile(
      await resolveEvidencePath(directory, source.data.checks.path),
    );
    const frozen = frozenChecksSchema.parse(parseJson(checkBytes.toString('utf8')));
    if (
      evidenceDigest(checkBytes) !== source.data.checks.sha256 ||
      frozen.task_execution_id !== trial.harbor_trial_id ||
      frozen.evidence_sha256 !== source.data.snapshot.sha256 ||
      !isDeepStrictEqual(frozen.checks.requirements, scenario.requirements)
    ) {
      throw new Error('Frozen checks changed or belong to different task inputs.');
    }
    const snapshotDirectory = await resolveEvidencePath(directory, source.data.snapshot.path);
    const manifest = await verifyReviewEvidence(snapshotDirectory, source.data.snapshot.sha256);
    if (manifest.execution_id !== run.execution_id || manifest.trial_id !== trial.trial_id) {
      throw new Error('The assigned review snapshot belongs to different task inputs.');
    }
    const revision = dirname(snapshotDirectory);
    const id = basename(revision);
    if (source.data.snapshot.path !== `judgments/${trial.trial_id}/${id}/evidence`) {
      throw new Error('Assigned reviews require the saved trial snapshot namespace.');
    }
    const pending = (scenario.expectations ?? []).filter(
      (expectation) =>
        source.data.reviews.find((review) => review.expectation_id === expectation.id)?.status !==
        'completed',
    );
    if (!pending.length) {
      throw new Error('The selected trial has no unresolved independent reviews.');
    }
    const data = structuredClone(source.data);
    data.status = 'queued';
    data.queued_at = assigned.created_at;
    data.started_at = null;
    data.finished_at = null;
    data.error = null;
    data.reviews = data.reviews.map((review) =>
      review.status === 'completed'
        ? review
        : { ...review, status: 'queued', attempt_id: null, path: null },
    );
    states.set(trial.trial_id, {
      path: `judgments/${trial.trial_id}/executions/${trial.harbor_trial_id}/revisions/${work.request_id}.json`,
      data,
    });
    for (const expectation of pending) {
      selection.reviews.push({
        trial,
        expectation,
        reviewers: [{ reviewer, source: 'task-model', reasoning_effort: null }],
      });
      prepared.push({
        directory: revision,
        id,
        snapshot: { directory: snapshotDirectory, sha256: source.data.snapshot.sha256, manifest },
        schema,
        schemaBody,
        prompt: renderReviewPrompt(skill, expectation),
      });
    }
  }
  return { work, selection, prepared, states };
};
