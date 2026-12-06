import { z } from 'zod';
import {
  workerCheckpointSchema,
  trialSelectionSchema,
  checkResultsSchema,
  sha256Schema,
  checkpointResultManifestSchema,
  controllerCaptureCollectionSchema,
} from '@malm/eval-contracts';

export const collectionSchema = z
  .object({
    directory: z.string().startsWith('/'),
    spool_directory: z.string().startsWith('/'),
    identity: z
      .object(workerCheckpointSchema.shape)
      .omit({
        attempts: true,
        files: true,
        redaction_checked: true,
        ephemeral_redaction_sha256: true,
      })
      .strict(),
    selected_trials: z.array(trialSelectionSchema).min(1),
    secrets: z.array(z.string()),
    ephemeral_secrets: z.array(z.string()).optional(),
  })
  .strict();
export type Collection = z.infer<typeof collectionSchema>;
export const trialCollectionSchema = controllerCaptureCollectionSchema;
export type TrialCollection = z.infer<typeof trialCollectionSchema>;
export const rawDiagnosticPolicySchema = z.enum([
  'included_when_available',
  'omitted_missing_redaction_values',
]);
export const currentRevisionSchema = z.object({ revision: z.uuid() }).strict();
export const resultManifestSchema = checkpointResultManifestSchema;
export const frozenCheckSchema = z
  .object({
    version: z.literal(1),
    task_execution_id: z.uuid(),
    task_outcome: z.enum(['completed', 'failed', 'cancelled']),
    evidence_sha256: sha256Schema,
    checks: checkResultsSchema,
    limitations: z.array(z.string()),
  })
  .strict();
export const captureFailureSchema = z.enum([
  'TRIAL_CHECKPOINT_INCOMPLETE',
  'TRIAL_CHECKPOINT_SCOPE_INVALID',
]);
export class CaptureError extends Error {
  constructor(
    readonly code: z.infer<typeof captureFailureSchema>,
    phase?: 'invocation' | 'execution' | 'result' | 'trial' | 'grading' | 'recovery' | 'publish',
  ) {
    super(
      `Worker evidence capture failed: ${code}${phase ? ` during ${phase}` : ''}. Preserve the native evidence.`,
    );
    this.name = 'CaptureError';
  }
}
