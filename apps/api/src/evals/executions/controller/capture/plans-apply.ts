import { sql } from 'drizzle-orm';
import type { Transaction, Database } from '../../../../database/connection.ts';
import { toJsonValue } from '@malm/contracts';
import {
  controllerResultHeadSchema,
  controllerTrialExecutionFailureSchema,
  controllerTraceMissingCause,
} from '@malm/eval-contracts';
import type { ControllerScope } from '@malm/eval-contracts';
import type { z } from 'zod';
import { withControllerAttempt } from '../ownership.ts';
import { ensureControllerExecutionState } from '../execution-state.ts';
import { controllerInterruptionSchema } from '../ownership.schema.ts';
import type { controllerAttemptRowSchema } from '../ownership.schema.ts';
import { controllerCaptureWork } from './work.ts';
import { trialCaptureStateSchema } from './trial-capture.schema.ts';
import { conflict, persist } from './plans.ts';

type State = z.infer<typeof trialCaptureStateSchema>;
type AttemptRow = z.infer<typeof controllerAttemptRowSchema>;
type Manifest = NonNullable<State['manifest']>;
type NativeAttempt = Manifest['attempts'][number];

const appliedCaptureDiffers = (state: State, hash: string) =>
  state.sha256 !== hash ||
  !state.verified ||
  !state.stop_proof ||
  (state.state !== 'verified' && state.state !== 'applied');

const captureUnsettled = (row: AttemptRow, manifest: Manifest, native: NativeAttempt) =>
  !manifest.attempts.every((attempt) => attempt.recovery.status !== 'incomplete') ||
  controllerInterruptionSchema.safeParse(row.safe_failure).success ||
  manifest.status === 'unknown' ||
  ['queued', 'running'].includes(native.status);

const appliedAttemptStatus = (unsettled: boolean, cancelled: number, native: NativeAttempt) =>
  unsettled
    ? cancelled
      ? 'cancelled'
      : 'unknown'
    : native.status === 'not_started'
      ? 'cancelled'
      : native.status;

// A started attempt that ended failed keeps the cause the capture derived
// from its task handoff. An earlier interruption cause is never replaced.
// A finished task without its trace is named, so its review can fail visibly.
const capturedFailure = (scope: ControllerScope, native: NativeAttempt, status: string) => {
  const cause =
    native.failure ??
    (native.status === 'completed' && native.recovery.missing.includes('trace')
      ? controllerTraceMissingCause
      : undefined);
  return ['failed', 'unknown'].includes(status) && cause
    ? controllerTrialExecutionFailureSchema.parse({
        protocol: 'trial_execution_failed_v1',
        scope,
        cause,
      })
    : undefined;
};

/** A single selected trial without a prepared image writes the execution result head here. */
const writeSingleTrialResultHead = async (
  client: Transaction,
  scope: ControllerScope,
  applied: { state: State; manifest: Manifest; hash: string },
) => {
  const { state, manifest, hash } = applied;
  const work = await controllerCaptureWork(client, scope);
  if (!work.prepared_image && (work.selection_manifest?.count ?? work.selection.length) === 1) {
    const head = controllerResultHeadSchema.parse({
      ...scope,
      protocol: 'controller_results_v1',
      action_revision: manifest.action_revision,
      sequence: manifest.sequence,
      status: manifest.status,
      manifest_sha256: hash,
      checkpoint: state.verified,
      stop_proof: state.stop_proof,
    });
    await ensureControllerExecutionState(client, scope);
    await client.execute(
      sql`UPDATE malm.execution_states SET result_head=${toJsonValue(head)}::jsonb,checkpoint=${toJsonValue(state.verified)}::jsonb,last_event_seq=${manifest.sequence},last_event_sha256=${hash},updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  }
};

export const applyTrialCapture = (pool: Database, scope: ControllerScope, hash: string) =>
  withControllerAttempt(pool, scope, async (client, row) => {
    if (!row.task_may_have_started) {
      throw conflict();
    }
    const state = trialCaptureStateSchema.parse(row.capture);
    const { manifest } = state;
    if (!manifest || appliedCaptureDiffers(state, hash)) {
      throw conflict();
    }
    const native = manifest.attempts[0];
    if (!native) {
      throw conflict();
    }
    // A cancel we requested wins over every runtime-lost cause: the stop was ours.
    const cancelled = (
      await client.execute(
        sql`SELECT 1 FROM malm.executions WHERE org_id=${scope.org_id}::uuid AND id=${scope.execution_id}::uuid AND cancel_requested_at IS NOT NULL`,
      )
    ).rows.length;
    const status = appliedAttemptStatus(captureUnsettled(row, manifest, native), cancelled, native);
    const failure = capturedFailure(scope, native, status);
    const applying = state.state !== 'applied';
    state.state = 'applied';
    await persist(client, scope, state);
    await client.execute(
      sql`UPDATE malm.attempts SET status=${status},checkpoint=${toJsonValue(state.verified)}::jsonb,retention_state='captured',${failure ? sql`failure=COALESCE(failure,${toJsonValue(failure)}::jsonb),` : sql``}${applying ? sql`checkpoint_applied_at=clock_timestamp(),` : sql``}updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND trial_id=${scope.trial_id} AND attempt=${scope.attempt}`,
    );
    await writeSingleTrialResultHead(client, scope, { state, manifest, hash });
    return state;
  });
