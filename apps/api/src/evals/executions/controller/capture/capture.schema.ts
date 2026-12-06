import { z } from 'zod';
import {
  controllerScopeSchema,
  controllerRuntimeResultSchema,
  kubernetesStopProofSchema,
  controllerCaptureResultSchema,
  checkpointReferenceSchema,
  sha256Schema,
  kubernetesReleaseProofSchema,
  executionStatusSchema,
  controllerTrialVerdictSchema,
} from '@malm/eval-contracts';

export const computeCollectionFailureSchema = z.strictObject({
  code: z.enum(['TRIAL_CHECKPOINT_INCOMPLETE', 'TRIAL_CHECKPOINT_SCOPE_INVALID']),
  phase: z.enum(['invocation', 'execution', 'result', 'trial', 'grading', 'recovery', 'publish']),
});

export const readComputeCollectionFailure = (stderr: string) => {
  // Worker stderr can contain evidence. Accept only the fixed checkpoint message.
  const match =
    /^CaptureError: Worker evidence capture failed: ([A-Z_]+) during ([a-z]+)\. Preserve the native evidence\.$/mu.exec(
      stderr,
    );
  const result = computeCollectionFailureSchema.safeParse({ code: match?.[1], phase: match?.[2] });
  return result.success ? result.data : null;
};

export const controllerOutcomeSchema = z
  .object({
    scope: controllerScopeSchema,
    result: z.union([
      controllerRuntimeResultSchema,
      z
        .object({
          execution_id: controllerScopeSchema.shape.execution_id,
          status: z.literal('unknown'),
        })
        .strict(),
    ]),
    proof: kubernetesStopProofSchema,
    directory: z.string().startsWith('/'),
    member_completion_sha256: sha256Schema.optional(),
  })
  .strict();
export const controllerMemberCompletionSchema = z
  .object({
    scope: controllerScopeSchema,
    harbor_trial_id: z.uuid(),
    artifact_sha256: sha256Schema,
    result: controllerRuntimeResultSchema.extend({ status: z.literal('completed') }).strict(),
  })
  .strict();
export const controllerRuntimeExitSchema = z
  .object({
    scope: controllerScopeSchema,
    code: z.number().int().nullable(),
    member_status: controllerRuntimeResultSchema.shape.status.optional(),
    stdout: z.string(),
    stderr: z.string(),
  })
  .strict();
export const runtimeExitConfirms = (
  exit: z.infer<typeof controllerRuntimeExitSchema> | null,
  status: z.infer<typeof controllerRuntimeResultSchema>['status'],
) =>
  exit?.member_status !== undefined
    ? (exit.code === 0 || exit.code === 1) && exit.member_status === status
    : exit?.code === (status === 'completed' ? 0 : 1);

export const controllerCaptureRequestedSchema = z
  .object({
    scope: controllerScopeSchema,
    unit: z.string().regex(/^malm-capture-[a-f0-9]{32}$/u),
    artifact_sha256: sha256Schema,
    fingerprint: sha256Schema,
  })
  .strict();
export const controllerCollectedCaptureSchema = z
  .object({
    scope: controllerScopeSchema,
    artifact_sha256: sha256Schema,
    result: controllerCaptureResultSchema,
  })
  .strict();
export const controllerVerifiedCaptureSchema = z
  .object({
    scope: controllerScopeSchema,
    sha256: sha256Schema,
    token: z.uuid(),
    reference: checkpointReferenceSchema,
    outcome: controllerTrialVerdictSchema.optional(),
  })
  .strict();

export const controllerReleaseReceiptSchema = z
  .object({
    scope: controllerScopeSchema,
    proof: kubernetesReleaseProofSchema,
    status: executionStatusSchema,
  })
  .strict();
