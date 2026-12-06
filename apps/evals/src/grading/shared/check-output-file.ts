import type { EvalRequirement } from '@malm/eval-contracts';
import type { GradingObservations } from '../../evidence/observations.schema.ts';
import { createCheckFinding, type Comparison } from './create-check-finding.ts';

export const checkOutputFile = (
  requirement: Extract<EvalRequirement, { kind: 'file' }>,
  observations: GradingObservations,
) => {
  const file = observations.files.find((entry) => entry.path === requirement.path);
  const comparisons: Comparison[] = [];
  const compare = (
    name: string,
    expected: boolean | string | undefined,
    actual: boolean | string | null,
  ) => {
    if (expected === undefined) {
      return;
    }
    comparisons.push({
      verdict: actual === null ? 'ungradable' : actual === expected ? 'pass' : 'fail',
      explanation:
        actual === null
          ? `File ${name} is unknown; missing collection does not prove absence.`
          : `File ${name}: expected ${String(expected)}, recorded ${String(actual)}.`,
      evidence: file?.evidence ?? [],
    });
  };
  compare('exists', requirement.expect.exists, file?.exists ?? null);
  compare('nonempty', requirement.expect.nonempty, file?.bytes == null ? null : file.bytes > 0);
  compare('sha256', requirement.expect.sha256, file?.sha256 ?? null);
  return createCheckFinding(
    requirement.id,
    file ? { path: file.path, exists: file.exists, bytes: file.bytes, sha256: file.sha256 } : null,
    comparisons,
  );
};
