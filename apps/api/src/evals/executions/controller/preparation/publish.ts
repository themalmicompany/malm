import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  controllerPreparationStopSchema,
  controllerPreparedImageSchema,
  preparedRegistryImageSchema,
} from '@malm/eval-contracts';
import type { portablePreparationResultSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { readControllerActionWork } from '../actions/ownership.ts';
import { commitControllerPreparation, failControllerPreparation } from '../actions/preparation.ts';
import { recoverPreparationPod } from '../runtime/child-pod.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { registryCredentials, validateBuilderArchive } from './builder.ts';
import { preparationExpectation, type PreparationContext } from './context.ts';
import { publishRequestedSchema } from './preparation.schema.ts';

type PublishInput = {
  preparation: z.infer<typeof portablePreparationResultSchema>;
  proof: z.infer<typeof controllerPreparationStopSchema>;
  podUid: string;
};

const registry = async (
  context: PreparationContext,
  operation: 'verify' | 'publish',
  preparation: PublishInput['preparation'],
) => {
  const request = {
    operation,
    image_export: preparation.image_export,
    ...registryCredentials(context.config),
  };
  const reply = await runControllerRegistry(context.runtime, request, context.signal);
  if (reply.code !== 0) {
    return null;
  }
  const published = preparedRegistryImageSchema.parse(parseJson(reply.stdout));
  if (published.config_digest !== preparation.image_export.image_id) {
    throw new Error('Registry image config differs from the verified preparation archive.');
  }
  return published;
};

const readPodWork = async (context: PreparationContext) => {
  const current = await readControllerActionWork(context.pool, context.action.scope);
  if (
    current.prepared_image ||
    current.controller_action.phase !== 'preparation' ||
    current.controller_action.state === 'finished'
  ) {
    return null;
  }
  return current;
};

const refreshPodProof = async (
  context: PreparationContext,
  { proof, podUid: uid }: PublishInput,
) => {
  // Registry work can outlast the initial stop proof's freshness window.
  const observed = await recoverPreparationPod(context.config, context.unit);
  if (!observed.created || observed.host.uid !== uid || 'replacement_uid' in observed.host) {
    throw new Error('Recovered preparation pod identity changed during registry work.');
  }
  return controllerPreparationStopSchema.parse({ ...proof, host: observed.host });
};

/** Records the one publication grant, then publishes while the action is still live. */
const publishOnce = async (context: PreparationContext, input: PublishInput) => {
  const scope = context.action.scope;
  const publishRequestedPath = join(context.directory, 'publish-requested.json');
  if (await optionalControllerFact(publishRequestedPath, publishRequestedSchema)) {
    throw new Error('The previous preparation publication could not be verified.');
  }
  await saveControllerFact(
    publishRequestedPath,
    publishRequestedSchema.parse({
      ...context.issuedValue,
      grant: randomUUID(),
      archive_sha256: input.preparation.image_export.archive_sha256,
    }),
  );
  const latest = await readPodWork(context);
  if (!latest) {
    return 'closed' as const;
  }
  if (latest.cancelled) {
    await failControllerPreparation(context.pool, scope, {
      stopped: await refreshPodProof(context, input),
      expected: preparationExpectation(context),
    });
    return 'closed' as const;
  }
  if (!latest.organization_live) {
    throw new Error('Preparation organization is no longer active.');
  }
  return registry(context, 'publish', input.preparation);
};

/** An image the registry does not hold yet: publish it only for a live organization. */
const publishUnverified = async (context: PreparationContext, input: PublishInput) => {
  // Read after verify so an observed cancellation can close the action
  // before starting a publication.
  const current = await readPodWork(context);
  if (!current) {
    return 'closed' as const;
  }
  if (current.cancelled) {
    await failControllerPreparation(context.pool, context.action.scope, {
      stopped: await refreshPodProof(context, input),
      expected: preparationExpectation(context),
    });
    return 'closed' as const;
  }
  if (!current.organization_live) {
    return null;
  }
  return publishOnce(context, input);
};

const commitPublished = async (
  context: PreparationContext,
  input: PublishInput,
  published: z.infer<typeof preparedRegistryImageSchema>,
) => {
  const scope = context.action.scope;
  const saved = controllerPreparedImageSchema.parse({
    protocol: 'controller_prepared_image_v1',
    artifact_sha256: context.action.artifact_sha256,
    preparation: input.preparation,
    registry: published,
  });
  const commitProof = await refreshPodProof(context, input);
  const latest = await readPodWork(context);
  if (!latest) {
    return;
  }
  if (latest.cancelled) {
    await failControllerPreparation(context.pool, scope, {
      stopped: commitProof,
      expected: preparationExpectation(context),
    });
    return;
  }
  await saveControllerFact(join(context.directory, 'prepared-image.json'), saved);
  const committed = await commitControllerPreparation(context.pool, scope, {
    image: saved,
    stopped: commitProof,
    expected: preparationExpectation(context),
  });
  if (committed === 'cancelled') {
    return;
  }
  console.log(
    JSON.stringify({
      event: 'controller_preparation_finished',
      execution_id: scope.execution_id,
      image: published.image,
    }),
  );
};

/** Validates the archive, verifies or publishes its image, and commits the stopped pod's proof. */
export const publishAndCommit = async (context: PreparationContext, input: PublishInput) => {
  const current = await readPodWork(context);
  if (!current) {
    return;
  }
  if (current.cancelled) {
    await failControllerPreparation(context.pool, context.action.scope, {
      stopped: input.proof,
      expected: preparationExpectation(context),
    });
    return;
  }
  await validateBuilderArchive(
    context.runtime,
    {
      unit: context.unit,
      directory: context.directory,
      coordinatorUid: input.podUid,
      preparation: input.preparation,
    },
    context.signal,
  );
  const published =
    (await registry(context, 'verify', input.preparation)) ??
    (await publishUnverified(context, input));
  if (published === 'closed') {
    return;
  }
  if (!published) {
    throw new Error('Frozen preparation image is not completely verified in the private registry.');
  }
  await commitPublished(context, input, published);
};
