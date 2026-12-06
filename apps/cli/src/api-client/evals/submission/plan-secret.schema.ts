import { z } from 'zod';

/** Local metadata only; the token is never written here or anywhere else on disk. */
export const planSecretRecordSchema = z.strictObject({
  schema_version: z.literal(1),
  execution_id: z.uuid(),
  evaluation_id: z.uuid(),
  org_id: z.uuid(),
});
export type PlanSecretRecord = z.infer<typeof planSecretRecordSchema>;

/** A read failure that carries the API's HTTP status, when it has one. */
export const planSecretReadFailureSchema = z
  .object({ details: z.object({ status: z.number().int() }).loose() })
  .loose();
