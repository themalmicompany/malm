import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  controllerPreparationExitSchema,
  controllerPreparationObservationSchema,
  controllerPreparationStopSchema,
} from '@malm/eval-contracts';
import type {
  portablePreparationResultSchema,
  preparationPodStoppedSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { recoverPreparationPod } from '../runtime/child-pod.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { readBuilderExport } from './builder.ts';
import type { PreparationContext } from './context.ts';
import { finishPod } from './finish.ts';
import { publishAndCommit } from './publish.ts';

type Observation = z.infer<typeof controllerPreparationObservationSchema>;
type PodReceipt = z.infer<typeof preparationPodStoppedSchema>;
type Refusal = { reason: string; refusal_code: string | undefined };

/**
 * The one pod-success predicate shared by the live and recovered paths: a
 * tagged pod receipt with the controller-observed zero exit and no refusal or
 * note. A pod cannot certify its own success, so both facts must agree.
 */
const cleanPodReceipt = (
  receipt: PodReceipt | null | undefined,
  exit: number | null | undefined,
): receipt is PodReceipt =>
  receipt != null &&
  exit === 0 &&
  receipt.exit_code === exit &&
  !receipt.refusal_code &&
  !receipt.message;

/** What the controller itself captured before a restart: its observed exit and the parsed result. */
const recordedResult = async (context: PreparationContext) => {
  const transferred = await readBuilderExport(context.directory);
  const recordedExit = await optionalControllerFact(
    join(context.directory, 'prepare-exit.json'),
    controllerPreparationExitSchema,
  );
  const transferredReceipt = transferred?.preparation.stopped;
  context.recordedExitCode = recordedExit ? recordedExit.code : transferredReceipt?.exit_code;
  const recorded = transferred
    ? controllerPreparationObservationSchema.parse({
        outcome: 'prepared',
        preparation: transferred.preparation,
      })
    : await optionalControllerFact(
        join(context.directory, 'observed.json'),
        controllerPreparationObservationSchema,
      );
  return { transferred, recorded };
};

/** Publishes a recovered result only while the recorded pod alone holds its name. */
const publishRecovered = async (
  context: PreparationContext,
  preparation: z.infer<typeof portablePreparationResultSchema>,
  receipt: PodReceipt,
) => {
  const recovered = await recoverPreparationPod(context.config, context.unit);
  // Only the pod the controller recorded may prove this preparation
  // stopped: a recorded creation, with no other UID at its name.
  if (!recovered.created || 'replacement_uid' in recovered.host) {
    return false;
  }
  const proof = controllerPreparationStopSchema.parse({
    protocol: 'controller_preparation_stop_v1',
    scope: context.action.scope,
    host: recovered.host,
    preparation: receipt,
  });
  // The same registry verify/publish and B2b-1 pod commit as a live
  // run; verify is idempotent, so a crash after publish re-checks it.
  await publishAndCommit(context, { preparation, proof, podUid: recovered.host.uid });
  return true;
};

/**
 * A restart lost the in-memory coordinator result. Resume only from what
 * the controller itself captured before the crash: its observed exit and
 * the parsed coordinator result. The pod's own files are never re-read.
 */
export const resumePreparation = async (context: PreparationContext) => {
  const { transferred, recorded } = await recordedResult(context);
  const receipt = recorded?.outcome === 'prepared' ? recorded.preparation.stopped : null;
  if (
    transferred &&
    recorded?.outcome === 'prepared' &&
    cleanPodReceipt(receipt, context.recordedExitCode) &&
    (await publishRecovered(context, recorded.preparation, receipt))
  ) {
    return;
  }
  // Nothing durable proves a clean result and its verified export: close
  // terminal with the recorded exit and never commit.
  await finishPod(context, {
    exit_code: context.recordedExitCode,
    reason:
      'Recovered pod-mode preparation: the recorded coordinator pod was deleted by UID and no clean controller-captured result and verified export were retained.',
    refusal_code: 'PREPARATION_POD_RECOVERED',
  });
};

/** The coordinator produced its image; the controller proves the pod stop by UID, publishes the export and commits the pod receipt. */
const publishLaunched = async (
  context: PreparationContext,
  preparation: z.infer<typeof portablePreparationResultSchema>,
  receipt: PodReceipt,
) => {
  const recovered = await recoverPreparationPod(context.config, context.unit);
  if (!recovered.created) {
    throw new Error('Pod preparation returned an image without its recorded coordinator pod.');
  }
  if ('replacement_uid' in recovered.host) {
    throw new Error('A replacement pod was observed at the recorded coordinator pod name.');
  }
  await publishAndCommit(context, {
    preparation,
    proof: controllerPreparationStopSchema.parse({
      protocol: 'controller_preparation_stop_v1',
      scope: context.action.scope,
      host: recovered.host,
      preparation: receipt,
    }),
    podUid: recovered.host.uid,
  });
};

const podRefusal = (
  pod: Extract<Observation, { pod: unknown }>['pod'],
  code: number | null,
): Refusal => {
  const refusal_code = pod.refusal_code;
  let reason =
    pod.message ?? `Pod preparation refused${refusal_code ? ` with ${refusal_code}` : ''}.`;
  if (code !== 0) {
    reason += ` Coordinator exited ${String(code)}.`;
  }
  return { reason, refusal_code };
};

/** Why a launched coordinator's result cannot be committed. */
const launchRefusal = (observed: Observation | undefined, code: number | null): Refusal => {
  if (!observed) {
    return {
      refusal_code: 'PREPARATION_POD_RESULT_MISSING',
      reason: `Pod preparation coordinator exited ${String(code)} without a valid result.`,
    };
  }
  if (observed.outcome === 'prepared') {
    const { stopped } = observed.preparation;
    return {
      refusal_code: stopped.refusal_code ?? 'PREPARATION_POD_EXIT_MISMATCH',
      reason: stopped.message ?? `Pod preparation reported prepared with exit ${String(code)}.`,
    };
  }
  if ('pod' in observed) {
    return podRefusal(observed.pod, code);
  }
  return {
    refusal_code: 'PREPARATION_POD_OUTCOME_UNEXPECTED',
    reason: `Pod preparation returned an unexpected ${observed.outcome} result (exit ${String(code)}).`,
  };
};

/** Commits a clean coordinator result, or closes the grant with the reason it cannot be. */
export const finishLaunched = async (
  context: PreparationContext,
  launched: NonNullable<PreparationContext['launched']>,
) => {
  let observed: Observation | undefined;
  try {
    observed = controllerPreparationObservationSchema.parse(parseJson(launched.stdout));
  } catch {
    // Empty or invalid stdout is handled as a failed coordinator result.
  }
  if (observed) {
    // Capture the coordinator result before any publish. A restart resumes
    // from this controller-owned record, never from the pod's own files.
    await saveControllerFact(join(context.directory, 'observed.json'), observed);
  }
  if (
    observed?.outcome === 'prepared' &&
    cleanPodReceipt(observed.preparation.stopped, launched.code)
  ) {
    await publishLaunched(context, observed.preparation, observed.preparation.stopped);
    return;
  }
  const { reason, refusal_code } = launchRefusal(observed, launched.code);
  const stderr = launched.stderr.trim();
  // The coordinator pod is already deleted by UID, so recovery is the stop
  // proof. Never throw past a deleted pod.
  await finishPod(context, {
    exit_code: launched.code,
    reason: stderr ? `${reason} ${stderr.slice(0, 512)}` : reason,
    stderr: launched.stderr,
    ...(refusal_code ? { refusal_code } : {}),
  });
};
