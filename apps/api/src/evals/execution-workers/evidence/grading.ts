import { isDeepStrictEqual } from 'node:util';
import type { Grade, TrialRecord, EvalConfig } from '@malm/eval-contracts';
import type { ObjectStore } from '@malm/object-storage';
import { verifyFrozenChecks } from './grading/checks.ts';
import { invalid, retainedReader, type RetainedManifest } from './grading/retained.ts';
import { verifyReviews } from './grading/reviews.ts';
import { verifySnapshot } from './grading/snapshot.ts';

/** The grade must belong to this trial and grade exactly the scenario's requirements and expectations. */
const gradesScenario = (
  grade: Grade,
  trial: TrialRecord,
  scenario: EvalConfig['scenarios'][number],
) =>
  isDeepStrictEqual(
    {
      execution_id: grade.execution_id,
      trial_id: grade.trial_id,
      task_execution_id: grade.basis?.task_execution_id,
      requirements: grade.checks.requirements,
      reviews: grade.reviews.map((item) => ({
        id: item.expectation_id,
        expectation: item.expectation,
      })),
    },
    {
      execution_id: trial.execution_id,
      trial_id: trial.trial_id,
      task_execution_id: trial.harbor_trial_id ?? null,
      requirements: scenario.requirements ?? [],
      reviews: (scenario.expectations ?? []).map((expectation) => ({
        id: expectation.id,
        expectation: expectation.text,
      })),
    },
  );

export const verifyRetainedGrading = async (options: {
  store: ObjectStore;
  bucket: string;
  prefix: string;
  org_id: string;
  manifest: RetainedManifest;
  grade: Grade;
  trial: TrialRecord;
  config: EvalConfig;
  signal: AbortSignal;
  citationBudget?: { remaining: number };
}) => {
  const { org_id, grade, trial, config } = options;
  const basis = grade.basis,
    scenario = config.scenarios.find((item) => item.id === trial.scenario_id);
  if (!scenario || !basis || !gradesScenario(grade, trial, scenario)) {
    throw invalid();
  }
  const context = { reader: retainedReader(options), org_id, grade, basis, trial, scenario };
  const snapshot = basis.evidence
    ? await verifySnapshot(context.reader, basis.evidence, {
        execution_id: grade.execution_id,
        trial,
      })
    : undefined;
  if (basis.checks) {
    await verifyFrozenChecks(context, basis.checks, snapshot);
  } else if (grade.checks.findings.some((finding) => finding.verdict !== 'error')) {
    throw invalid();
  }
  await verifyReviews({
    ...context,
    budget: options.citationBudget ?? { remaining: 128 },
    snapshot,
  });
};
