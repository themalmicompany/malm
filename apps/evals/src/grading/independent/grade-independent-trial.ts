import type { z } from 'zod';
import type { judgeStateReferenceSchema } from '../../storage/review/state-reference.schema.ts';
import { v4 as randomUUID } from 'uuid';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import {
  gradeSchema,
  MTEST_OBSERVATION_COLLISION_LIMITATION,
  MTEST_OBSERVATION_MISSING_LIMITATION,
  expectedMtestObservationFinding,
  mtestObservationIssueId,
  mtestObservationSourcesCollide,
  reviewAttemptSchema,
  type Grade,
  type EvalRunRecord,
  type TrialRecord,
  type JudgeEvidenceManifest,
} from '@malm/eval-contracts';
import { readAutomaticJudgeState } from '../../storage/review/read-automatic-state.ts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { validateReviewAgainstManifest, verifyReviewEvidence } from '../review/validate-review.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';
import { saveGrade } from '../../storage/grade-storage.ts';
import { scenarioResult } from '../shared/scenario-result.ts';
import { readObservationReceipts } from './read-observation-receipts.ts';

/** Project pinned independent revisions without consulting feedback or launching any model. */
export const gradeIndependentTrial = async (
  directory: string,
  run: EvalRunRecord,
  trial: TrialRecord,
  assignedRevision?: Pick<Grade, 'grade_id' | 'created_at'>,
  judgeState?: z.infer<typeof judgeStateReferenceSchema>,
) => {
  const revision =
    assignedRevision === undefined
      ? undefined
      : {
          grade_id: gradeSchema.shape.grade_id.parse(assignedRevision.grade_id),
          created_at: gradeSchema.shape.created_at.parse(assignedRevision.created_at),
        };
  const scenario = run.config.scenarios.find((entry) => entry.id === trial.scenario_id);
  if (!scenario) {
    throw new Error('Independent grading requires the saved independent policy and scenario.');
  }
  const source = await readAutomaticJudgeState(directory, run, trial, judgeState);
  const state = source.status === 'available' ? source.data : null;
  const terminal =
    run.status !== 'running' ||
    (state
      ? ['error', 'cancelled', 'completed'].includes(state.status)
      : !['running', 'queued'].includes(trial.status));
  const limitations = [
    state?.error ??
      (source.status !== 'available' ? 'No current independent review state was retained.' : ''),
  ].filter(Boolean);
  let checks: Grade['checks'] = { requirements: scenario.requirements ?? [], findings: [] };
  let checkReference: NonNullable<Grade['basis']>['checks'] = null;
  let taskOutcome: NonNullable<Grade['basis']>['task_outcome'] = null;
  let verifiedManifest: JudgeEvidenceManifest | undefined;
  if (state?.checks && state.snapshot) {
    try {
      const bytes = await readFile(await resolveEvidencePath(directory, state.checks.path));
      if (evidenceDigest(bytes) !== state.checks.sha256) {
        throw new Error('Frozen checks changed.');
      }
      const frozen = frozenChecksSchema.parse(parseJson(bytes.toString('utf8')));
      if (
        frozen.task_execution_id !== trial.harbor_trial_id ||
        frozen.evidence_sha256 !== state.snapshot.sha256 ||
        !isDeepStrictEqual(frozen.checks.requirements, scenario.requirements)
      ) {
        throw new Error('Frozen checks belong to different task inputs.');
      }
      const manifest = await verifyReviewEvidence(
        await resolveEvidencePath(directory, state.snapshot.path),
        state.snapshot.sha256,
      );
      if (manifest.execution_id !== run.execution_id || manifest.trial_id !== trial.trial_id) {
        throw new Error('The frozen manifest belongs to another trial.');
      }
      verifiedManifest = manifest;
      checks = frozen.checks;
      checkReference = state.checks;
      taskOutcome = frozen.task_outcome;
      limitations.push(...frozen.limitations);
    } catch {
      limitations.push('Frozen deterministic checks could not be validated.');
    }
  }
  if (state?.snapshot && checkReference && verifiedManifest) {
    const snapshot = state.snapshot;
    const observationRequirements = (scenario.requirements ?? []).filter(
      (requirement) => requirement.kind === 'linear-observation',
    );
    if (observationRequirements.length) {
      const collision = mtestObservationSourcesCollide(verifiedManifest.sources);
      const receipts = collision
        ? undefined
        : await readObservationReceipts(directory, snapshot.path);
      const limitation = collision
        ? MTEST_OBSERVATION_COLLISION_LIMITATION
        : receipts
          ? undefined
          : MTEST_OBSERVATION_MISSING_LIMITATION;
      if (limitation) {
        limitations.push(limitation);
      }
      const issueId = mtestObservationIssueId({
        observation: 'observation' in scenario ? scenario.observation : undefined,
        agent_index: trial.coding_agent_index,
        repetition: trial.repetition,
      });
      const findings = checks.findings.map((finding) => {
        if (!observationRequirements.some((entry) => entry.id === finding.requirement_id)) {
          return finding;
        }
        return expectedMtestObservationFinding({
          requirement_id: finding.requirement_id,
          evidence_directory: snapshot.path,
          issue_id: issueId,
          scope: {
            execution_id: run.execution_id,
            trial_id: trial.trial_id,
            attempt: trial.attempt,
          },
          frozen: finding,
          receipts,
        });
      });
      checks = { ...checks, findings };
    }
  }
  const reviews: Grade['reviews'] = [];
  for (const expectation of scenario.expectations ?? []) {
    const selected = state?.reviews.find((entry) => entry.expectation_id === expectation.id);
    const base = {
      expectation_id: expectation.id,
      expectation: expectation.text,
      supporting_interaction: null,
      evidence: [],
      attribution: 'independent_judge' as const,
    };
    if (
      selected?.status === 'completed' &&
      selected.path &&
      state?.snapshot &&
      checkReference &&
      verifiedManifest
    ) {
      try {
        const bytes = await readFile(await resolveEvidencePath(directory, selected.path));
        const attempt = reviewAttemptSchema.parse(parseJson(bytes.toString('utf8')));
        if (
          attempt.status !== 'completed' ||
          attempt.attempt_id !== selected.attempt_id ||
          attempt.execution_id !== run.execution_id ||
          attempt.trial_id !== trial.trial_id ||
          attempt.task_execution_id !== trial.harbor_trial_id ||
          attempt.expectation_id !== expectation.id ||
          attempt.expectation !== expectation.text ||
          attempt.expectation_sha256 !== evidenceDigest(expectation.text) ||
          attempt.evidence_sha256 !== state.snapshot.sha256
        ) {
          throw new Error('The selected review belongs to different task inputs.');
        }
        const validated = await validateReviewAgainstManifest(
          JSON.stringify(attempt.judgment),
          expectation.id,
          await resolveEvidencePath(directory, state.snapshot.path),
          verifiedManifest,
        );
        reviews.push({
          ...base,
          grade: validated.grade,
          explanation: validated.explanation,
          judgment: {
            path: selected.path,
            sha256: evidenceDigest(bytes),
            judgment_id: attempt.judgment_id,
            attempt_id: attempt.attempt_id,
          },
        });
        limitations.push(...validated.limitations);
        continue;
      } catch {
        limitations.push(`Independent review ${expectation.id} could not be validated.`);
      }
    }
    const error =
      terminal ||
      (selected && ['completed', 'error', 'timed_out', 'cancelled'].includes(selected.status));
    reviews.push({
      ...base,
      grade: error ? 'error' : 'pending',
      judgment: null,
      explanation: error
        ? 'No valid independent review is available for this execution. Self-review was not substituted.'
        : 'The independent review has not completed.',
    });
  }
  if (!checkReference && terminal) {
    checks.findings = (scenario.requirements ?? []).map((requirement) => ({
      requirement_id: requirement.id,
      verdict: 'error',
      observation: null,
      evidence: [],
      explanation: 'Frozen deterministic evidence could not be graded.',
      error: {
        code: 'FROZEN_CHECKS_UNAVAILABLE',
        message: 'No valid frozen check revision is available.',
        hint: 'Preserve the snapshot and recover grading from saved evidence. Do not replay task actions to refresh a report.',
      },
    }));
  }
  const grade = gradeSchema.parse({
    grade_id: revision?.grade_id ?? randomUUID(),
    execution_id: run.execution_id,
    trial_id: trial.trial_id,
    created_at: revision?.created_at ?? new Date().toISOString(),
    grader: { name: 'independent-interface-checks', version: '1.0.0' },
    grading_policy: 'independent-v1',
    basis: {
      task_execution_id: trial.harbor_trial_id ?? null,
      task_outcome: taskOutcome,
      evidence: state?.snapshot ?? null,
      checks: checkReference,
    },
    checks,
    reviews,
    limitations: [...new Set(limitations)],
  });
  if (revision && Buffer.byteLength(JSON.stringify(grade, null, 2)) > 1024 ** 2) {
    throw new Error('Assigned grade exceeds the hosted metadata limit.');
  }
  return {
    grade,
    result: scenarioResult(grade.checks, grade.reviews),
    path: await saveGrade(directory, grade),
  };
};
