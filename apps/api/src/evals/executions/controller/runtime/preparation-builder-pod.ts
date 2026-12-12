import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { createOwnedResource } from './owned-resource.ts';
import { ChildPodError, deleteOwnedResource } from './child-access.ts';
import { observeChildCreate } from './child-host-proof.ts';
import type { PreparationPodBudget } from './preparation-pod-manifests.ts';
import {
  preparationBuilderImage,
  preparationBuilderJournal,
  preparationBuilderNamespace,
  preparationBuilderPodName,
  preparationBuilderServiceAccount,
} from './child-pod-names.ts';
import { computeCreatedResourceSchema } from './compute.schema.ts';
import { preparationBuilderIntentSchema, preparationBuilderSchema } from './child.schema.ts';
import { preparationBuilderPodManifest } from './preparation-pod-manifests.ts';
import { preparationBuilderPodObservationSchema } from './preparation-pod.schema.ts';

type PreparationBuilderExpectation = {
  name: string;
  namespace: string;
  uid: string;
  intent: string;
  image: string;
  serviceAccountName: string;
  preparationId: string;
};

type PreparationBuilderObservation = ReturnType<
  typeof preparationBuilderPodObservationSchema.parse
>;

const preparationBuilderMetadataChanged = (
  parsed: PreparationBuilderObservation,
  expected: PreparationBuilderExpectation,
) =>
  parsed.metadata.name !== expected.name ||
  parsed.metadata.namespace !== expected.namespace ||
  parsed.metadata.uid !== expected.uid ||
  parsed.metadata.labels['malm.io/runtime-intent'] !== expected.intent ||
  parsed.metadata.labels['malm.io/preparation-id'] !== expected.preparationId ||
  Boolean(parsed.metadata.deletionTimestamp);

const preparationBuilderSpecChanged = (
  parsed: PreparationBuilderObservation,
  expected: PreparationBuilderExpectation,
) =>
  parsed.spec.serviceAccountName !== expected.serviceAccountName ||
  parsed.spec.containers.some((container) => container.image !== expected.image) ||
  parsed.spec.volumes.some(
    (volume) =>
      typeof volume === 'object' &&
      volume !== null &&
      ('secret' in volume ||
        'csi' in volume ||
        'projected' in volume ||
        'persistentVolumeClaim' in volume),
  );

const assertPreparationBuilderPod = (pod: unknown, expected: PreparationBuilderExpectation) => {
  const parsed = preparationBuilderPodObservationSchema.parse(pod);
  if (
    preparationBuilderMetadataChanged(parsed, expected) ||
    preparationBuilderSpecChanged(parsed, expected)
  ) {
    throw new ChildPodError(
      'PREPARATION_BUILDER_IDENTITY_CHANGED',
      'Preparation builder pod differs from its original identity or holds a credential mount.',
    );
  }
  return parsed;
};

/** Re-read the owned builder for an exec. The command separately checks its downward API UID. */
export const verifyPreparationBuilder = async (config: ExecutionControllerConfig, unit: string) => {
  const journal = preparationBuilderJournal(config, unit);
  const intent = await optionalControllerFact(
    join(journal, 'intent.json'),
    preparationBuilderIntentSchema,
  );
  const builder = await optionalControllerFact(
    join(journal, 'builder.json'),
    preparationBuilderSchema,
  );
  if (
    !intent ||
    !builder ||
    intent.unit !== unit ||
    builder.unit !== unit ||
    intent.namespace !== builder.namespace ||
    intent.name !== builder.name ||
    intent.preparation_id !== builder.preparation_id
  ) {
    throw new ChildPodError(
      'PREPARATION_BUILDER_IDENTITY_CHANGED',
      'Owned preparation builder is missing.',
      journal,
    );
  }
  const response = await controllerKubectl(config, [
    '-n',
    builder.namespace,
    'get',
    'pod',
    builder.name,
    '-o',
    'json',
  ]);
  assertPreparationBuilderPod(parseJson(response.stdout), {
    name: builder.name,
    namespace: builder.namespace,
    uid: builder.uid,
    intent: intent.intent_id,
    image: intent.image,
    serviceAccountName: intent.service_account_name,
    preparationId: builder.preparation_id,
  });
  return builder;
};

/**
 * Wait until the owned builder is scheduled and its local daemon is ready.
 */
const observePreparationBuilderReady = async (
  config: ExecutionControllerConfig,
  expected: PreparationBuilderExpectation & { journal: string; signal: AbortSignal },
) => {
  const deadline = Date.now() + 120000;
  for (;;) {
    expected.signal.throwIfAborted();
    const response = await controllerKubectl(config, [
      '-n',
      expected.namespace,
      'get',
      'pod',
      expected.name,
      '-o',
      'json',
    ]);
    const pod = assertPreparationBuilderPod(parseJson(response.stdout), expected);
    const status = pod.status.containerStatuses?.[0];
    if (pod.status.podIP && status?.ready && status.restartCount === 0) {
      return pod.status.podIP;
    }
    if (Date.now() >= deadline) {
      throw new ChildPodError(
        'PREPARATION_BUILDER_PLACEMENT_UNCONFIRMED',
        'Preparation builder placement is unconfirmed; the pod never accepted a build.',
        expected.journal,
        'inspect the builder namespace, its admission policy and pod events, then retry; the unverified builder is deleted by UID.',
      );
    }
    await delay(1000, undefined, { signal: expected.signal });
  }
};

/**
 * Create the tokenless builder. Only an authorized controller exec can reach its daemon.
 */
export const preparePreparationBuilder = async (
  config: ExecutionControllerConfig,
  input: PreparationPodBudget & {
    unit: string;
    preparationId: string;
    intentId: string;
    signal: AbortSignal;
  },
) => {
  const namespace = preparationBuilderNamespace(config);
  const image = preparationBuilderImage(config);
  const serviceAccountName = preparationBuilderServiceAccount(config);
  const journal = preparationBuilderJournal(config, input.unit);
  const name = preparationBuilderPodName(input.preparationId);
  input.signal.throwIfAborted();
  await mkdir(journal, { recursive: true, mode: 0o700 });
  await saveControllerFact(
    join(journal, 'intent.json'),
    preparationBuilderIntentSchema.parse({
      protocol: 'controller_preparation_builder_v1',
      unit: input.unit,
      preparation_id: input.preparationId,
      namespace,
      name,
      service_account_name: serviceAccountName,
      intent_id: input.intentId,
      image,
      artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
    }),
  );
  const identity = { namespace, name, intent_id: input.intentId };
  const uid = await createOwnedResource(
    config,
    {
      journal,
      kind: 'pod',
      identity,
      body: preparationBuilderPodManifest({
        image,
        preparationId: input.preparationId,
        intent: input.intentId,
        name,
        namespace,
        serviceAccountName,
        apparmor: config.CONTROLLER_TRIAL_APPARMOR,
        cpuMillis: input.cpuMillis,
        memoryMiB: input.memoryMiB,
      }),
    },
    input.signal,
  );
  const podIP = await observePreparationBuilderReady(config, {
    name,
    namespace,
    uid,
    intent: input.intentId,
    image,
    serviceAccountName,
    preparationId: input.preparationId,
    journal,
    signal: input.signal,
  });
  await saveControllerFact(
    join(journal, 'builder.json'),
    preparationBuilderSchema.parse({
      protocol: 'controller_preparation_builder_v1',
      unit: input.unit,
      preparation_id: input.preparationId,
      namespace,
      name,
      uid,
      pod_ip: podIP,
      observed_at: new Date().toISOString(),
    }),
  );
};

/**
 * Release the builder by its recorded UID. A create fence whose receipt was
 * lost is adopted; anything else at the name is a foreign object, which is
 * recorded by its UID and never touched. Idempotent, so every terminal path
 * can call it.
 */
export const releasePreparationBuilder = async (
  config: ExecutionControllerConfig,
  unit: string,
) => {
  const journal = preparationBuilderJournal(config, unit);
  const intent = await optionalControllerFact(
    join(journal, 'intent.json'),
    preparationBuilderIntentSchema,
  );
  if (!intent) {
    return;
  }
  const identity = {
    namespace: intent.namespace,
    name: intent.name,
    intent_id: intent.intent_id,
  };
  const recordedPod = await optionalControllerFact(
    join(journal, 'pod-created.json'),
    computeCreatedResourceSchema,
  );
  const pod =
    recordedPod ??
    (await observeChildCreate(config, { journal, kind: 'pod', intent: identity })).created;
  if (pod) {
    await deleteOwnedResource(config, journal, {
      kind: 'pod',
      namespace: pod.namespace ?? intent.namespace,
      name: pod.name,
      uid: pod.uid,
    });
  }
};
