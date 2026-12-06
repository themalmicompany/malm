import type { Grade, EvalScenario } from '@malm/eval-contracts';

/**
 * The observation finding cites exactly the two controller receipts. They become analysis
 * documents so an analyst can cite the bodies without inventing evidence.
 */
export const observationDocumentReferences = (
  scenario: EvalScenario,
  grade: Grade | null,
): string[] => {
  if (!grade) {
    return [];
  }
  const observationIds = new Set(
    (scenario.requirements ?? [])
      .filter((requirement) => requirement.kind === 'linear-observation')
      .map((requirement) => requirement.id),
  );
  if (!observationIds.size) {
    return [];
  }
  return grade.checks.findings
    .filter((finding) => observationIds.has(finding.requirement_id))
    .flatMap((finding) => finding.evidence.map((reference) => reference.path));
};
