import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, kubernetesSandboxProvider, parseJson, toJsonValue } from '@malm/contracts';
import type { ObjectStore } from '@malm/object-storage';
import type { Database } from '../../../../database/connection.ts';
import {
  controllerPreparationInvocationSchema,
  controllerPreparationRequest,
  preparationOptionsFromRequest,
  preparedRegistryImageSchema,
} from '@malm/eval-contracts';
import type { controllerExecutionActionSchema } from '@malm/eval-contracts';
import { readControllerActionWork, markControllerActionUncertain } from '../actions/ownership.ts';
import { requestControllerPreparation } from '../actions/preparation.ts';
import {
  findReusableControllerPreparation,
  reuseControllerPreparation,
} from '../actions/preparation-reuse.ts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { pinnedControllerRuntime } from '../release.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { stageControllerInputs } from './inputs.ts';
import { ChildPodError } from '../runtime/child-pod.ts';
import { registryCredentials } from './builder.ts';
import { runCandidatePreparation } from './candidate-image.ts';
import { claimCredentials, heartbeat, type CredentialPolicy } from './claim.ts';
import type { ActionWork, PreparationGrant, PreparationContext } from './context.ts';
import { finishPod } from './finish.ts';
import { finishLaunched, resumePreparation } from './outcome.ts';
import { preparationIntentSchema, preparationIssuedSchema } from './preparation.schema.ts';
import { userRefusals } from './refusals.ts';

/**
 * An unchanged revision reuses its verified prepared image; a missing or changed image
 * builds fresh, and a registry error retries on the next tick.
 */
const reusedPreparation = async (
  { config, pool, action, runtime, signal }: PreparationGrant,
  work: ActionWork,
) => {
  if (work.controller_action.request_sha256) {
    return false;
  }
  const scope = action.scope;
  const reusable = await findReusableControllerPreparation(pool, scope);
  const reply = reusable
    ? await runControllerRegistry(
        runtime,
        {
          operation: 'verify',
          image_export: reusable.preparation.image_export,
          ...registryCredentials(config),
        },
        signal,
      )
    : null;
  if (!reusable || reply?.code !== 0) {
    return false;
  }
  const verified = preparedRegistryImageSchema.parse(parseJson(reply.stdout));
  if (
    canonicalJson(toJsonValue(verified)).hash !== canonicalJson(toJsonValue(reusable.registry)).hash
  ) {
    return false;
  }
  await reuseControllerPreparation(pool, scope, reusable);
  console.log(
    JSON.stringify({
      event: 'controller_preparation_reused',
      execution_id: scope.execution_id,
      image: verified.image,
    }),
  );
  return true;
};

type Launch = {
  work: ActionWork;
  store: ObjectStore;
  invocation: z.infer<typeof controllerPreparationInvocationSchema>;
  policy: CredentialPolicy | undefined;
};

/** Reads the durable launch marker, or records it and runs the coordinator for a claimed, eligible grant. */
const launchPreparation = async (context: PreparationContext, launch: Launch) => {
  const { config, pool, directory, unit } = context;
  const { work } = launch;
  const scope = context.action.scope;
  const issuedPath = join(directory, 'launch-requested.json');
  context.issued = await optionalControllerFact(issuedPath, preparationIssuedSchema);
  if (
    context.issued &&
    canonicalJson(toJsonValue(context.issued)).hash !==
      canonicalJson(toJsonValue(context.issuedValue)).hash
  ) {
    throw new Error('Preparation launch marker differs from its original ownership.');
  }
  if (!context.issued && work.controller_action.state === 'claimed' && work.eligible) {
    await stageControllerInputs(
      launch.store,
      config.S3_BUCKET,
      scope,
      work.input_manifest,
      context.signal,
    );
    context.signal.throwIfAborted();
    if (
      await requestControllerPreparation(pool, scope, {
        fingerprint: canonicalJson(toJsonValue(launch.invocation)).hash,
        credentialPolicy: launch.policy,
      })
    ) {
      await saveControllerFact(issuedPath, context.issuedValue);
      context.issued = context.issuedValue;
      context.launched = await runCandidatePreparation(
        context.runtime,
        {
          unit,
          directory,
          scope,
          options: preparationOptionsFromRequest(context.request),
          evalConfig: work.config,
          inputManifest: work.input_manifest,
          // Step 4b passes the organization's sandbox choice here.
          sandbox: { provider: kubernetesSandboxProvider },
        },
        context.signal,
      );
      await saveControllerFact(join(directory, 'prepare-exit.json'), {
        code: context.launched.code,
      });
    }
  }
};

const runGrant = async (context: PreparationContext, launch: Launch) => {
  await launchPreparation(context, launch);
  if (!context.issued) {
    // A crash between the external request and its durable marker, or an
    // ineligible claim, still proves the pod name absent before it closes.
    await finishPod(context, {
      reason:
        'Preparation did not record a launch marker; the deterministic coordinator pod name is absent.',
      refusal_code: 'PREPARATION_POD_NOT_LAUNCHED',
    });
    return;
  }
  if (!context.launched) {
    await resumePreparation(context);
    return;
  }
  await finishLaunched(context, context.launched);
};

/** The terminal record of an issued grant that threw. */
const failedGrantClosure = (context: PreparationContext, error: unknown) => ({
  exit_code: context.launched?.code ?? context.recordedExitCode,
  reason: `Pod-mode preparation did not complete: ${
    error instanceof Error ? error.message : 'unknown error'
  }`,
  refusal_code:
    error instanceof ChildPodError && error.code in userRefusals
      ? error.code
      : 'PREPARATION_POD_FAILED',
  ...(error instanceof ChildPodError ? { public_message: error.message } : {}),
  stderr: context.launched?.stderr,
  error,
});

const closeFailedGrant = async (context: PreparationContext, error: unknown) => {
  if (context.issued) {
    try {
      // Close only after proving the UID-owned preparation pods stopped.
      await finishPod(context, failedGrantClosure(context, error));
      return;
    } catch (recoveryError) {
      await markControllerActionUncertain(context.pool, context.action.scope);
      throw recoveryError;
    }
  }
  await markControllerActionUncertain(context.pool, context.action.scope);
  throw error;
};

/** One durable build grant; recovery only stops, observes and publishes its original bytes. */
export const runControllerPreparation = async ({
  config,
  pool,
  store,
  action,
  signal,
}: {
  config: ExecutionControllerConfig;
  pool: Database;
  store: ObjectStore;
  action: z.infer<typeof controllerExecutionActionSchema>;
  signal: AbortSignal;
}) => {
  const scope = action.scope;
  const work = await readControllerActionWork(pool, scope);
  if (
    work.prepared_image ||
    work.controller_action.phase !== 'preparation' ||
    work.controller_action.state === 'finished'
  ) {
    return;
  }
  const { runtime } = await pinnedControllerRuntime(config, action.artifact_sha256);
  const hash = canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const directory = join(config.CONTROLLER_STATE_DIRECTORY, 'preparations', hash);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const grant = {
    config,
    pool,
    action,
    runtime,
    directory,
    unit: `malm-preparation-${hash}`,
    signal,
  };
  if (await reusedPreparation(grant, work)) {
    return;
  }
  const claimedCredentials = await claimCredentials(grant, work);
  const request = controllerPreparationRequest(
    scope,
    work.config,
    work.input_manifest.sha256,
    action.resources,
  );
  if (config.CONTROLLER_PROTECTED_ADDRESSES.length) {
    request.protected_addresses = config.CONTROLLER_PROTECTED_ADDRESSES;
  }
  const invocation = controllerPreparationInvocationSchema.parse({ operation: 'prepare', request });
  const intent = preparationIntentSchema.parse({
    ...invocation,
    scope,
    artifact_sha256: action.artifact_sha256,
  });
  await saveControllerFact(join(directory, 'intent.json'), intent);
  const lifetime = new AbortController();
  const context: PreparationContext = {
    ...grant,
    request,
    issuedValue: preparationIssuedSchema.parse({ scope, artifact_sha256: action.artifact_sha256 }),
    signal: AbortSignal.any([signal, lifetime.signal]),
    issued: null,
  };
  const policy = claimedCredentials?.policy;
  const lease = heartbeat(context, { work, policy, lifetime });
  try {
    await runGrant(context, { work, store, invocation, policy });
  } catch (error) {
    await closeFailedGrant(context, error);
  } finally {
    lifetime.abort();
    await lease;
  }
};
