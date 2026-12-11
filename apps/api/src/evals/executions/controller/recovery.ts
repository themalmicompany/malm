import type { Database } from '../../../database/connection.ts';
import type { ControllerScope } from '@malm/eval-contracts';
import { markTrialUncertain } from './ownership-release.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { readRecoveryFacts } from './recovery-facts.ts';
import type { RecoveryFacts } from './recovery-facts.ts';
import { releaseNoStart } from './recovery-no-start.ts';
import { resumeRecordedLaunch } from './recovery-launch.ts';

/** No launch was recorded, or its placement was never journaled, and no task started. */
const neverLaunched = ({ row, requested, placement }: RecoveryFacts) =>
  !row.task_may_have_started &&
  (!row.launch_intent || Boolean(requested?.placement_protocol && !placement));

/** Recover the recorded resource only; restarting a coordinator never starts task code. */
export const recoverControllerAttempt = async (
  config: ExecutionControllerConfig,
  pool: Database,
  scope: ControllerScope,
) => {
  const facts = await readRecoveryFacts(config, pool, scope);
  const { row, requested, fact } = facts;
  if (neverLaunched(facts)) {
    return releaseNoStart(facts, false);
  }
  if (!fact || !requested || !row.launch_intent) {
    await markTrialUncertain(pool, scope);
    return 'uncertain-original-intent';
  }
  return resumeRecordedLaunch(facts, fact, requested);
};
