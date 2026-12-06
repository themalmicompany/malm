import { z } from 'zod';

const fields = { harbor_trial_id: z.uuid() };
const modelAdmitSchema = z
  .object({ ...fields, event: z.literal('model_admit'), phase: z.enum(['task', 'debrief']) })
  .strict();
const modelCancelSchema = z
  .object({ ...fields, event: z.literal('model_cancel'), admission_id: z.uuid() })
  .strict();
const modelReleaseSchema = z
  .object({
    ...fields,
    event: z.literal('model_release'),
    admission_id: z.uuid(),
  })
  .strict();
const taskReadySchema = z
  .object({
    ...fields,
    event: z.literal('task_evidence_ready'),
    timestamp: z.iso.datetime(),
    outcome: z.enum(['completed', 'failed', 'cancelled']),
    step_result: z.object({ step_name: z.literal('task') }).catchall(z.json()),
  })
  .strict();
export const hostRequestSchema = z.discriminatedUnion('event', [
  modelAdmitSchema,
  modelCancelSchema,
  modelReleaseSchema,
  taskReadySchema,
]);
export type HostRequest = z.infer<typeof hostRequestSchema>;
export const modelAdmissionSchema = z.custom<{
  trial: string;
  controller: AbortController;
  release: (() => Promise<void>) | undefined;
}>();
export type ModelAdmission = z.infer<typeof modelAdmissionSchema>;
