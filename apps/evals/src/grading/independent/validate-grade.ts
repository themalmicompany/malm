import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { parseJson } from '@malm/contracts';
import {
  expectedMtestObservationFinding,
  reviewAttemptSchema,
  mtestObservationIssueId,
  mtestObservationSourcesCollide,
  type Grade,
  type EvalScenario,
  type JudgeEvidenceManifest,
  type TrialRecord,
} from '@malm/eval-contracts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { validateReviewAgainstManifest, verifyReviewEvidence } from '../review/validate-review.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { readObservationReceipts } from './read-observation-receipts.ts';

/**
 * Every frozen finding must survive byte-for-byte; only a `linear-observation` finding may
 * differ, and then only as the deterministic recomputation from the staged receipts.
 */
const checksMatch = async (
  directory: string,
  grade: Grade,
  frozen: Grade['checks'],
  scenario: EvalScenario,
  trial: TrialRecord,
  manifest: JudgeEvidenceManifest | undefined,
) => {
  if (
    !isDeepStrictEqual(frozen.requirements, grade.checks.requirements) ||
    frozen.findings.length !== grade.checks.findings.length ||
    !isDeepStrictEqual(
      frozen.findings.map((finding) => finding.requirement_id),
      grade.checks.findings.map((finding) => finding.requirement_id),
    )
  ) {
    return false;
  }
  const observationIds = new Set(
    (scenario.requirements ?? [])
      .filter((requirement) => requirement.kind === 'linear-observation')
      .map((requirement) => requirement.id),
  );
  if (!observationIds.size) {
    return isDeepStrictEqual(frozen, grade.checks);
  }
  const evidence = grade.basis?.evidence;
  if (!evidence || !manifest) {
    return false;
  }
  const receipts = mtestObservationSourcesCollide(manifest.sources)
    ? undefined
    : await readObservationReceipts(directory, evidence.path);
  const issueId = mtestObservationIssueId({
    observation: 'observation' in scenario ? scenario.observation : undefined,
    agent_index: trial.coding_agent_index,
    repetition: trial.repetition,
  });
  for (const finding of grade.checks.findings) {
    const original = frozen.findings.find(
      (entry) => entry.requirement_id === finding.requirement_id,
    );
    if (!original) {
      return false;
    }
    if (!observationIds.has(finding.requirement_id)) {
      if (!isDeepStrictEqual(original, finding)) {
        return false;
      }
      continue;
    }
    const expected = expectedMtestObservationFinding({
      requirement_id: finding.requirement_id,
      evidence_directory: evidence.path,
      issue_id: issueId,
      scope: {
        execution_id: grade.execution_id,
        trial_id: trial.trial_id,
        attempt: trial.attempt,
      },
      frozen: original,
      receipts,
    });
    if (!isDeepStrictEqual(expected, finding)) {
      return false;
    }
  }
  return true;
};

/** Reads validate pinned revisions; neither newer reviews nor feedback can replace them. */
export const validateIndependentGrade = async (
  directory: string,
  grade: Grade,
  trial: TrialRecord,
  scenario: EvalScenario,
) => {
  const basis = grade.basis;
  if (!basis || basis.task_execution_id !== (trial.harbor_trial_id ?? null)) {
    return false;
  }
  try {
    let evidenceDirectory: string | undefined;
    let manifest: JudgeEvidenceManifest | undefined;
    if (basis.evidence) {
      evidenceDirectory = await resolveEvidencePath(directory, basis.evidence.path);
      manifest = await verifyReviewEvidence(evidenceDirectory, basis.evidence.sha256);
      if (manifest.execution_id !== grade.execution_id || manifest.trial_id !== trial.trial_id) {
        return false;
      }
    }
    if (basis.checks) {
      const bytes = await readFile(await resolveEvidencePath(directory, basis.checks.path));
      if (evidenceDigest(bytes) !== basis.checks.sha256 || !basis.evidence) {
        return false;
      }
      const frozen = frozenChecksSchema.parse(parseJson(bytes.toString('utf8')));
      if (
        frozen.task_execution_id !== basis.task_execution_id ||
        frozen.task_outcome !== basis.task_outcome ||
        frozen.evidence_sha256 !== basis.evidence.sha256 ||
        !(await checksMatch(directory, grade, frozen.checks, scenario, trial, manifest))
      ) {
        return false;
      }
    }
    for (const review of grade.reviews) {
      if (!review.judgment) {
        continue;
      }
      const bytes = await readFile(await resolveEvidencePath(directory, review.judgment.path));
      if (evidenceDigest(bytes) !== review.judgment.sha256) {
        return false;
      }
      const attempt = reviewAttemptSchema.parse(parseJson(bytes.toString('utf8')));
      if (
        attempt.status !== 'completed' ||
        attempt.execution_id !== grade.execution_id ||
        attempt.trial_id !== trial.trial_id ||
        attempt.task_execution_id !== basis.task_execution_id ||
        attempt.evidence_sha256 !== basis.evidence?.sha256 ||
        attempt.attempt_id !== review.judgment.attempt_id ||
        attempt.judgment_id !== review.judgment.judgment_id ||
        attempt.expectation_id !== review.expectation_id ||
        attempt.expectation !== review.expectation ||
        attempt.expectation_sha256 !== evidenceDigest(review.expectation) ||
        attempt.judgment.grade !== review.grade ||
        attempt.judgment.explanation !== review.explanation
      ) {
        return false;
      }
      if (!manifest || !evidenceDirectory) {
        return false;
      }
      await validateReviewAgainstManifest(
        JSON.stringify(attempt.judgment),
        review.expectation_id,
        evidenceDirectory,
        manifest,
      );
    }
    return true;
  } catch {
    return false;
  }
};
