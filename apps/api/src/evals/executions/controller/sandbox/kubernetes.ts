import type { z } from 'zod';
import { canonicalJson, sameJson, toJsonValue, type JsonValue } from '@malm/contracts';
import {
  controllerPlacementSchema,
  controllerReviewerCaptureSchema,
  kubernetesAbsenceConfirmationSchema,
  kubernetesAbsenceProofSchema,
  kubernetesLaunchIntentSchema,
  kubernetesObservationSchema,
  kubernetesPodIdentitySchema,
  kubernetesPodPlanSchema,
  kubernetesReleaseProofSchema,
  kubernetesSandboxKind,
  kubernetesStopProofSchema,
  type KubernetesControlRequest,
  type KubernetesLaunchIntent,
  type KubernetesPodIdentity,
  type Sandbox,
  type SandboxIntent,
  type SandboxProof,
  sandboxIntentLabel as intentLabel,
} from '@malm/eval-contracts';
import { controllerNoStartCleanupSchema } from '../config.schema.ts';
import { kubernetesControl } from '../control.ts';
import { ControllerOperationError } from '../diagnostics.ts';
import type { SandboxAdapter, SandboxObservation } from './adapter.ts';

const kind = kubernetesSandboxKind;
const releaseWithoutAcknowledgementSchema = kubernetesReleaseProofSchema
  .omit({ acknowledgement_sha256: true })
  .strict();

const invalid = (cause?: unknown) =>
  new ControllerOperationError(
    'SANDBOX_RECORD_INVALID',
    'A stored sandbox record is not a valid Kubernetes record. Retain the sandbox and its workspace, then inspect the record before releasing anything.',
    { cause },
  );

/** A stored object's fields, refusing one that would shadow a field the record holds itself. */
const fields = (value: JsonValue, owned: string[]) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid();
  }
  if (owned.some((key) => key in value)) {
    throw invalid();
  }
  return value;
};

/** Validate an adapter-owned record read back from the database. */
const read = <T>(schema: z.ZodType<T>, record: { kind: string }, value: () => unknown): T => {
  if (record.kind !== kind) {
    throw invalid();
  }
  const parsed = schema.safeParse(value());
  if (!parsed.success) {
    throw invalid(parsed.error);
  }
  return parsed.data;
};

/** Kubernetes-only callers outside this adapter read the recorded pod through these. */
export const launchOf = (intent: SandboxIntent) =>
  read(kubernetesLaunchIntentSchema, intent, () => ({
    ...fields(intent.spec, ['intent_id', 'pod_name', 'created_at']),
    intent_id: intent.labels[intentLabel],
    pod_name: intent.name,
    created_at: intent.created_at,
  }));

export const podOf = (sandbox: Sandbox) =>
  read(kubernetesPodIdentitySchema, sandbox, () => ({
    ...fields(sandbox.detail, ['uid']),
    uid: sandbox.id,
  }));

const proofOf = <T>(schema: z.ZodType<T>, proof: SandboxProof) =>
  read(schema, proof, () => ({
    ...fields(proof.detail, ['observed_at']),
    observed_at: proof.observed_at,
  }));

/** The stored records for the helper's wire types; the readers above invert them. */
export const kubernetesIntentRecord = ({
  intent_id,
  pod_name,
  created_at,
  ...spec
}: KubernetesLaunchIntent): SandboxIntent => ({
  kind,
  name: pod_name,
  labels: { [intentLabel]: intent_id },
  created_at,
  spec: toJsonValue(spec),
});

export const kubernetesSandboxRecord = (
  { uid, ...detail }: KubernetesPodIdentity,
  intentId: string,
): Sandbox => ({ kind, id: uid, labels: { [intentLabel]: intentId }, detail: toJsonValue(detail) });

type KubernetesProof =
  | z.infer<typeof kubernetesStopProofSchema>
  | z.infer<typeof kubernetesReleaseProofSchema>
  | z.infer<typeof releaseWithoutAcknowledgementSchema>
  | z.infer<typeof kubernetesAbsenceProofSchema>;

export const kubernetesProofRecord = ({
  observed_at,
  ...detail
}: KubernetesProof): SandboxProof => ({
  kind,
  observed_at,
  detail: toJsonValue(detail),
});

const toSandbox = (operation: KubernetesControlRequest, identity: KubernetesPodIdentity) =>
  kubernetesSandboxRecord(identity, operation.intent_id);
const toProof = kubernetesProofRecord;

const observation = (operation: KubernetesControlRequest, value: unknown): SandboxObservation => {
  const observed = kubernetesObservationSchema.parse(value);
  return observed.state === 'absent'
    ? observed
    : {
        state: observed.state,
        sandbox: toSandbox(operation, observed.identity),
        ended: ['Failed', 'Succeeded', 'Unknown'].includes(observed.phase),
      };
};

/** Trial and reviewer pods through the sealed Kubernetes helper. */
export const kubernetesSandbox: SandboxAdapter = {
  plan: async (config, operation) => {
    const plan = kubernetesPodPlanSchema.parse(
      await kubernetesControl(config, { ...operation, operation: 'plan' }),
    );
    return kubernetesIntentRecord(
      kubernetesLaunchIntentSchema.parse({
        protocol: 'kubernetes_attempt_v1',
        intent_id: operation.intent_id,
        pod_name: 'trial-' + operation.context_id.replaceAll('-', ''),
        namespace: operation.environment.namespace,
        image: operation.environment.image,
        artifact_sha256: config.CONTROLLER_RUNTIME_SHA256,
        pod_spec_sha256: canonicalJson(toJsonValue(plan)).hash,
        created_at: new Date().toISOString(),
      }),
    );
  },
  place: async (config, operation) =>
    observation(operation, await kubernetesControl(config, { ...operation, operation: 'place' })),
  observe: async (config, operation, sandbox) =>
    observation(
      operation,
      await kubernetesControl(config, {
        ...operation,
        operation: 'observe',
        ...(sandbox ? { identity: podOf(sandbox) } : {}),
      }),
    ),
  stop: async (config, operation, sandbox) =>
    toProof(
      kubernetesStopProofSchema.parse(
        await kubernetesControl(config, {
          ...operation,
          operation: 'stop',
          identity: podOf(sandbox),
        }),
      ),
    ),
  release: async (config, operation, { sandbox, acknowledgementSha256 }) =>
    toProof(
      kubernetesReleaseProofSchema.parse(
        await kubernetesControl(config, {
          ...operation,
          operation: 'release',
          identity: podOf(sandbox),
          acknowledgement_sha256: acknowledgementSha256,
        }),
      ),
    ),
  removeUnstarted: async (config, operation, sandbox) => {
    const identity = podOf(sandbox);
    const removed = controllerNoStartCleanupSchema.parse(
      await kubernetesControl(config, { ...operation, operation: 'discard-unstarted', identity }),
    );
    return toProof(
      releaseWithoutAcknowledgementSchema.parse({
        ...removed,
        identity,
        observed_at: new Date().toISOString(),
      }),
    );
  },
  confirmAbsent: async (config, operation, sandbox) => {
    const identity = sandbox ? podOf(sandbox) : null;
    const absent = kubernetesAbsenceConfirmationSchema.parse(
      await kubernetesControl(config, {
        ...operation,
        operation: 'confirm-absent',
        identity: identity ?? undefined,
      }),
    );
    return toProof(
      kubernetesAbsenceProofSchema.parse({
        placement: 'absent',
        identity,
        workspace_absent: absent.workspace_absent,
        observed_at: new Date().toISOString(),
      }),
    );
  },
  captureReviewer: async (config, operation, sandbox) =>
    controllerReviewerCaptureSchema.parse(
      await kubernetesControl(config, {
        ...operation,
        operation: 'capture-reviewer',
        identity: sandbox ? podOf(sandbox) : undefined,
      }),
    ),

  plannedFor: (intent, operation) => {
    const launch = launchOf(intent);
    return (
      launch.intent_id === operation.intent_id &&
      launch.pod_name === 'trial-' + operation.context_id.replaceAll('-', '') &&
      launch.namespace === operation.environment.namespace &&
      launch.image === operation.environment.image
    );
  },
  artifact: (intent) => launchOf(intent).artifact_sha256,
  refines: (recorded, observed) => {
    const pod = podOf(observed);
    return (
      sameJson({ ...pod, ...podOf(recorded) }, pod) && sameJson(recorded.labels, observed.labels)
    );
  },
  names: (intent, sandbox) => {
    const launch = launchOf(intent);
    const pod = podOf(sandbox);
    return pod.name === launch.pod_name && pod.namespace === launch.namespace;
  },
  placed: (sandbox) => Boolean(podOf(sandbox).node_uid),
  startable: (sandbox) => {
    const pod = podOf(sandbox);
    return Boolean(pod.node_uid && pod.volume_uid);
  },
  stopped: (proof, sandbox) =>
    sameJson(proofOf(kubernetesStopProofSchema, proof).identity, podOf(sandbox)),
  released: (proof, sandbox, acknowledgementSha256) => {
    if (acknowledgementSha256 === null) {
      return sameJson(proofOf(releaseWithoutAcknowledgementSchema, proof).identity, podOf(sandbox));
    }
    const released = proofOf(kubernetesReleaseProofSchema, proof);
    return (
      released.acknowledgement_sha256 === acknowledgementSha256 &&
      sameJson(released.identity, podOf(sandbox))
    );
  },
  absent: (proof, sandbox) => {
    const absent = proofOf(kubernetesAbsenceProofSchema, proof);
    return sandbox === null
      ? absent.identity === null
      : absent.identity !== null &&
          absent.identity.node_uid === undefined &&
          sameJson(absent.identity, podOf(sandbox));
  },
  capturedFrom: (capture, sandbox) => sameJson(capture.identity, podOf(sandbox)),
  grant: (scope, intent, sandbox) =>
    controllerPlacementSchema.parse({ scope, intent: launchOf(intent), identity: podOf(sandbox) }),
};
