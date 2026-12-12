import { isDeepStrictEqual } from 'node:util';
import {
  agentAuthMethod,
  type EvalAgent,
  type EvalRunRecord,
  type ExecutionPlan,
  type TrialRecord,
} from '@malm/eval-contracts';
import { validateIndependentGrade } from '../grading/independent/validate-grade.ts';
import { scenarioResult } from '../grading/shared/scenario-result.ts';
import { readTrialEvidence } from '../evidence/read-evidence.ts';
import { summarizeEvidence } from './summarize-evidence.ts';
import { readResultGrades } from './selection/read.ts';
import type { ResultRevisionSelection } from './selection/revision.schema.ts';
import { readTrialInterruption } from './interruption/index.ts';
import { readAnalysisDocuments } from './analysis/input/documents.ts';
import { reportHash } from './html/state/report-state.ts';
import type { inspectRunOwner } from '../storage/execution-lock.ts';
import { readReviewProgress } from '../storage/review/read-review-progress.ts';

type Grades = Awaited<ReturnType<typeof readResultGrades>>;
type Reviewing = Awaited<ReturnType<typeof readReviewProgress>>;
type Grade = NonNullable<Grades['latest']>['data'];
type Checks = Parameters<typeof scenarioResult>[0];
type Evidence = Awaited<ReturnType<typeof readTrialEvidence>>;
type Interruption = Awaited<ReturnType<typeof readTrialInterruption>>;
type AuthMethod = ReturnType<typeof agentAuthMethod>;

export type TrialContext = {
  directory: string;
  execution: EvalRunRecord;
  scenario: EvalRunRecord['config']['scenarios'][number];
  agent: EvalAgent;
  trial: TrialRecord;
  savedTrials: TrialRecord[];
  owner: Awaited<ReturnType<typeof inspectRunOwner>>;
  plans: readonly ExecutionPlan[];
  revisions: ResultRevisionSelection | undefined;
  sourceHashes: Map<string, string>;
  documentHashes: Map<string, string>;
};

const assertGradeScope = (grade: Grade, context: TrialContext) => {
  if (
    grade.execution_id !== context.execution.execution_id ||
    grade.trial_id !== context.trial.trial_id
  ) {
    throw new Error(
      'A saved grade belongs to another trial. Restore the correct grade association before reading scenario results.',
    );
  }
  if (
    !isDeepStrictEqual(grade.checks.requirements, context.scenario.requirements) ||
    !isDeepStrictEqual(
      grade.reviews.map((review) => ({
        id: review.expectation_id,
        text: review.expectation,
      })),
      context.scenario.expectations ?? [],
    )
  ) {
    throw new Error(
      'Grade requirements differ from the saved scenario. Regrade using the original execution configuration before reading its result.',
    );
  }
};

const acceptedGrade = async (
  context: TrialContext,
  grades: Grades,
  reviewing: Reviewing,
): Promise<Grade | null> => {
  const selected = grades.latest?.data ?? null;
  const grade =
    selected &&
    (await validateIndependentGrade(context.directory, selected, context.trial, context.scenario))
      ? selected
      : null;
  if (selected && !grade) {
    reviewing.summary.status = 'error';
    reviewing.summary.message =
      'The selected grade has an invalid evidence or review revision. No accepted grade was projected.';
  }
  if (grade) {
    assertGradeScope(grade, context);
  }
  return grade;
};

const recordStatus = (context: TrialContext) =>
  context.savedTrials.some((saved) => saved.trial_id === context.trial.trial_id)
    ? 'available'
    : context.execution.status === 'running'
      ? 'pending'
      : 'unavailable';

const gradeStatus = (context: TrialContext, grade: Grade | null) =>
  grade ? 'available' : context.execution.status === 'running' ? 'pending' : 'unavailable';

const gradeRevisions = (grades: Grades) =>
  grades.revisions.map((source) =>
    source.status === 'available'
      ? {
          status: source.status,
          path: source.path,
          grade_id: source.data.grade_id,
          created_at: source.data.created_at,
        }
      : source,
  );

const resultFor = (outcome: TrialRecord['status'], checks: Checks, grade: Grade | null) =>
  outcome === 'failed'
    ? ('error' as const)
    : outcome !== 'completed'
      ? ('not_graded' as const)
      : scenarioResult(checks, grade?.reviews);

const trialResult = ({
  context,
  grades,
  reviewing,
  grade,
  checks,
  authMethod,
  interruption,
  evidence,
}: {
  context: TrialContext;
  grades: Grades;
  reviewing: Reviewing;
  grade: Grade | null;
  checks: Checks;
  authMethod: AuthMethod;
  interruption: Interruption;
  evidence: Evidence;
}) => {
  const outcome = grade?.basis?.task_outcome ?? context.trial.status;
  return {
    trial: context.trial,
    record_status: recordStatus(context),
    coding_agent: context.agent,
    auth_method: authMethod,
    scenario: context.scenario,
    grading_policy: context.execution.grading_policy,
    judging: reviewing.summary,
    grade,
    grades: gradeRevisions(grades),
    interruption,
    result: resultFor(outcome, checks, grade),
    grade_status: gradeStatus(context, grade),
    evidence: summarizeEvidence(evidence),
  };
};

const trialDocuments = (context: TrialContext) =>
  context.execution.status === 'running'
    ? null
    : readAnalysisDocuments(
        context.directory,
        context.trial,
        Boolean(context.scenario.preparation),
      );

const recordTrialSource = async (
  context: TrialContext,
  grade: Grade | null,
  evidence: Evidence,
) => {
  const documents = await trialDocuments(context);
  if (documents) {
    context.documentHashes.set(context.trial.trial_id, documents.sha256);
  }
  context.sourceHashes.set(
    context.trial.trial_id,
    reportHash(
      JSON.stringify({
        trial: context.trial,
        grade,
        evidence,
        documents: documents?.sha256 ?? null,
      }),
    ),
  );
};

export const readTrialResult = async (context: TrialContext) => {
  const { directory, execution, trial, scenario, agent, owner, revisions } = context;
  const [grades, evidence, reviewing] = await Promise.all([
    readResultGrades(directory, execution, trial, revisions),
    readTrialEvidence(directory, trial),
    readReviewProgress(
      directory,
      execution,
      trial,
      owner,
      revisions?.find((entry) => entry.trial_id === trial.trial_id)?.judge_state,
    ),
  ]);
  const grade = await acceptedGrade(context, grades, reviewing);
  const checks = grade?.checks ?? { requirements: scenario.requirements ?? [], findings: [] };
  const authMethod = agentAuthMethod(agent, context.plans);
  const interruption = await readTrialInterruption(directory, trial, authMethod);
  await recordTrialSource(context, grade, evidence);
  return trialResult({
    context,
    grades,
    reviewing,
    grade,
    checks,
    authMethod,
    interruption,
    evidence,
  });
};

export type TrialResult = Awaited<ReturnType<typeof readTrialResult>>;
