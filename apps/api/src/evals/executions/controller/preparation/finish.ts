import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerFailureCauseSchema,
  controllerPreparationNoStartSchema,
  controllerPreparationStopSchema,
  preparationOptionsFromRequest,
  preparationPodFinishedSchema,
} from '@malm/eval-contracts';
import { failControllerPreparation } from '../actions/preparation.ts';
import { controlStrippedText } from '../diagnostics.ts';
import { recoverPreparationPod } from '../runtime/child-pod.ts';
import { preparationExpectation, type PreparationContext } from './context.ts';
import { reportPreparationFailure, userRefusals } from './refusals.ts';

type FinishInput = {
  exit_code?: number | null | undefined;
  reason: string;
  refusal_code?: string;
  stderr?: string | undefined;
  error?: unknown;
  /** Written for the user; everything else stays in the private diagnostic. */
  public_message?: string;
};

/** The user-facing cause: a refusal written for the user keeps its own message and next step. */
const userCause = (input: FinishInput, code: string) => {
  const userNext = userRefusals[code];
  return controllerFailureCauseSchema.parse({
    code,
    message:
      (userNext && input.public_message
        ? controlStrippedText(input.public_message).slice(0, 512)
        : undefined) || 'Preparation failed before any trial could start.',
    next:
      userNext ??
      'Retry the execution. If it fails again, ask the server operator to read the controller diagnostics for this execution.',
  });
};

type RecoveredPod = Awaited<ReturnType<typeof recoverPreparationPod>>;

/** A recorded creation closes with its stop proof; otherwise the pod name is proven absent. */
const closureProof = (context: PreparationContext, recovered: RecoveredPod, input: FinishInput) => {
  const scope = context.action.scope;
  if (!recovered.created) {
    return controllerPreparationNoStartSchema.parse({
      protocol: 'controller_preparation_no_start_v1',
      scope,
      host: recovered.host,
      launch: 'not_requested',
      preparation_resources_absent: true,
    });
  }
  const preparation = preparationPodFinishedSchema.parse({
    schema_version: 1,
    preparation_sha256: canonicalJson(toJsonValue(preparationOptionsFromRequest(context.request)))
      .hash,
    exit_code: input.exit_code ?? null,
    ...(input.refusal_code ? { refusal_code: input.refusal_code } : {}),
    message: input.reason.slice(0, 1024),
  });
  return controllerPreparationStopSchema.parse({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: recovered.host,
    preparation,
  });
};

/**
 * The one pod-mode terminal path. Recovery deletes only the recorded UID (or
 * proves the deterministic name absent) and then records a controller-observed
 * closure. A Kubernetes API error escapes to the next tick.
 */
export const finishPod = async (context: PreparationContext, input: FinishInput) => {
  const { config, pool } = context;
  const scope = context.action.scope;
  const recovered = await recoverPreparationPod(config, context.unit);
  const expected = preparationExpectation(context);
  const code = input.refusal_code ?? 'PREPARATION_POD_FAILED';
  const cause = userCause(input, code);
  const status = await failControllerPreparation(pool, scope, {
    stopped: closureProof(context, recovered, input),
    expected,
    cause,
  });
  if (status === 'failed') {
    await reportPreparationFailure(config, scope, {
      code,
      reason: input.reason,
      exitCode: input.exit_code,
      stderr: input.stderr,
      error: input.error,
    });
  }
};
