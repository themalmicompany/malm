import { isDeepStrictEqual } from 'node:util';
import { parseJson, isJsonObject } from '@malm/contracts';
import {
  expectedMtestObservationFinding,
  mtestObservationEvidencePaths,
  mtestObservationIssueId,
  mtestObservationSourcesCollide,
} from '@malm/eval-contracts';
import type { CheckFinding, Grade } from '@malm/eval-contracts';
import { retainedFrozenChecksSchema } from './frozen-checks.schema.ts';
import { invalid, type RetainedGrading, type RetainedManifest } from './retained.ts';
import type { RetainedSnapshot } from './snapshot.ts';

type Receipts = { before: ReturnType<typeof parseJson>; after: ReturnType<typeof parseJson> };
type ChecksRevision = NonNullable<NonNullable<Grade['basis']>['checks']>;

const decodeReceipt = (bytes: Buffer) => {
  try {
    return parseJson(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
};

/** Observation receipts count only when both exist and the snapshot has no colliding source. */
const readReceipts = async (
  context: RetainedGrading,
  evidencePath: string,
  snapshot: RetainedSnapshot | undefined,
): Promise<Receipts | undefined> => {
  const { reader } = context;
  const paths = mtestObservationEvidencePaths(evidencePath);
  const kept = (path: string) => reader.manifest.files.some((file) => file.path === path);
  if (
    !snapshot ||
    mtestObservationSourcesCollide(snapshot.snapshot.sources) ||
    !kept(paths.before) ||
    !kept(paths.after)
  ) {
    return undefined;
  }
  const [before, after] = await Promise.all([
    reader.sourceBytes(paths.before),
    reader.sourceBytes(paths.after),
  ]);
  const decodedBefore = decodeReceipt(before);
  const decodedAfter = decodeReceipt(after);
  return decodedBefore !== undefined && decodedAfter !== undefined
    ? { before: decodedBefore, after: decodedAfter }
    : undefined;
};

const boundReceipt = (receipt: ReturnType<typeof parseJson>, manifest: RetainedManifest) =>
  isJsonObject(receipt) &&
  receipt['config_sha256'] === manifest.config_sha256 &&
  receipt['source_sha256'] === manifest.input_sha256;
const boundReceipts = (receipts: Receipts, manifest: RetainedManifest) =>
  boundReceipt(receipts.before, manifest) && boundReceipt(receipts.after, manifest);

const observationIds = (scenario: RetainedGrading['scenario']) =>
  new Set(
    (scenario.requirements ?? [])
      .filter((requirement) => requirement.kind === 'linear-observation')
      .map((requirement) => requirement.id),
  );

/** Every retained finding must equal its frozen finding, or the observation finding it implies. */
const verifyFindings = (
  context: RetainedGrading,
  frozen: CheckFinding[],
  observed: { evidence_directory: string; receipts: Receipts | undefined },
) => {
  const { reader, org_id, grade, trial, scenario } = context;
  const observations = observationIds(scenario);
  const issueId = mtestObservationIssueId({
    observation: 'observation' in scenario ? scenario.observation : undefined,
    agent_index: trial.coding_agent_index,
    repetition: trial.repetition,
  });
  const expected = (original: CheckFinding) =>
    observations.has(original.requirement_id)
      ? expectedMtestObservationFinding({
          requirement_id: original.requirement_id,
          evidence_directory: observed.evidence_directory,
          issue_id: issueId,
          scope: {
            org_id,
            execution_id: trial.execution_id,
            trial_id: trial.trial_id,
            attempt: trial.attempt,
          },
          binding: {
            source_sha256: reader.manifest.input_sha256,
            config_sha256: reader.manifest.config_sha256,
          },
          frozen: original,
          receipts: observed.receipts,
        })
      : original;
  for (const finding of grade.checks.findings) {
    const original = frozen.find((entry) => entry.requirement_id === finding.requirement_id);
    if (!original || !isDeepStrictEqual(expected(original), finding)) {
      throw invalid();
    }
  }
};

/** Retained findings must match the frozen deterministic checks they were graded from. */
export const verifyFrozenChecks = async (
  context: RetainedGrading,
  checks: ChecksRevision,
  snapshot: RetainedSnapshot | undefined,
) => {
  const { reader, grade, basis, trial, scenario } = context;
  const evidence = basis.evidence;
  if (
    !evidence ||
    !trial.harbor_trial_id ||
    checks.path !== `judgments/${trial.trial_id}/executions/${trial.harbor_trial_id}/checks.json`
  ) {
    throw invalid();
  }
  const frozen = await reader.read(checks.path, retainedFrozenChecksSchema, checks.sha256);
  if (
    !isDeepStrictEqual(
      {
        task_execution_id: frozen.task_execution_id,
        task_outcome: frozen.task_outcome,
        evidence_sha256: frozen.evidence_sha256,
        requirements: frozen.checks.requirements,
        findings: frozen.checks.findings.map((finding) => finding.requirement_id),
      },
      {
        task_execution_id: basis.task_execution_id,
        task_outcome: basis.task_outcome,
        evidence_sha256: evidence.sha256,
        requirements: grade.checks.requirements,
        findings: grade.checks.findings.map((finding) => finding.requirement_id),
      },
    )
  ) {
    throw invalid();
  }
  const receipts = observationIds(scenario).size
    ? await readReceipts(context, evidence.path, snapshot)
    : undefined;
  if (receipts && !boundReceipts(receipts, reader.manifest)) {
    throw invalid();
  }
  verifyFindings(context, frozen.checks.findings, { evidence_directory: evidence.path, receipts });
};
