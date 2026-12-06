import { sha256 } from '@malm/contracts';
import { mtestObservationEvidencePaths } from '@malm/eval-contracts';

type CheckpointFile = { path: string; bytes: number; sha256: string };
type Reader = {
  read(path: string, optional?: boolean | 'diagnostic'): Promise<Buffer | null>;
};
type ScenarioConfig = {
  scenarios: ReadonlyArray<{
    id: string;
    requirements?: ReadonlyArray<{ kind: string }> | undefined;
  }>;
};

/** Only a scenario that declares the check may carry controller observation files. */
export const declaresLinearObservation = (config: ScenarioConfig, scenarioId: string): boolean =>
  config.scenarios
    .find((scenario) => scenario.id === scenarioId)
    ?.requirements?.some((requirement) => requirement.kind === 'linear-observation') ?? false;

/**
 * Carry the controller-staged observation receipts into the new saved checkpoint so the
 * report and analysis can cite them. The original capture stays untouched; a scenario
 * without the check never reads the fixed paths, and an absent pair leaves the inventory
 * exactly as it was.
 */
export const addControllerObservationCopies = async (
  source: Reader,
  files: Map<string, CheckpointFile>,
  input: { snapshotPath: string; config: ScenarioConfig; scenarioId: string },
) => {
  if (!declaresLinearObservation(input.config, input.scenarioId)) {
    return;
  }
  const paths = mtestObservationEvidencePaths(input.snapshotPath);
  const before = await source.read(paths.before, true);
  const after = await source.read(paths.after, true);
  if (!before && !after) {
    return;
  }
  if (!before || !after) {
    throw new Error('Saved grading requires both controller observation receipts.');
  }
  for (const body of [before, after]) {
    if (body.length > 1024 ** 2) {
      throw new Error('Controller observation receipt is oversized.');
    }
  }
  for (const [path, body] of [
    [paths.before, before],
    [paths.after, after],
  ] as const) {
    files.set(path, { path, sha256: sha256(body), bytes: body.length });
  }
};
