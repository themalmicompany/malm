import { checkResultsSchema, type Grade } from '@malm/eval-contracts';
import type { ScenarioResult } from './types/grading-types.schema.ts';

export type { ScenarioResult } from './types/grading-types.schema.ts';

/** Derive a scenario attempt's result from saved findings, without grading evidence again. */
export const scenarioResult = (
  checks: Grade['checks'],
  reviews: Grade['reviews'] = [],
): ScenarioResult => {
  if (!checks.requirements.length && !checks.findings.length && !reviews.length) {
    return 'not_graded';
  }
  const { requirements, findings } = checkResultsSchema.parse(checks);
  if (
    findings.some((finding) => finding.verdict === 'fail') ||
    reviews.some((review) => review.grade === 'failed')
  ) {
    return 'failed';
  }
  if (
    findings.some((finding) => finding.verdict === 'error') ||
    reviews.some((review) => review.grade === 'error')
  ) {
    return 'error';
  }
  if (
    findings.length < requirements.length ||
    reviews.some((review) => review.grade === 'pending')
  ) {
    return 'not_graded';
  }
  if (
    findings.some((finding) => finding.verdict === 'ungradable') ||
    reviews.some((review) => review.grade === 'ungradable')
  ) {
    return 'ungradable';
  }
  return 'passed';
};

export const scenarioResultLabel: Record<ScenarioResult, string> = {
  passed: 'Passed',
  failed: 'Failed',
  ungradable: 'Ungradable',
  error: 'Error',
  not_graded: 'Not graded',
};
