/**
 * The CLI's `--json` envelope and the evidence download receipt, as the suite
 * reads them. Only the fields this suite consumes are described; the CLI owns
 * the full shapes.
 */
import { z } from 'zod';

const envelope = <T extends z.ZodType>(data: T) => z.looseObject({ ok: z.literal(true), data });

export const failureEnvelopeSchema = z.looseObject({
  ok: z.literal(false),
  error: z.looseObject({
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
  }),
});

export const setupResultSchema = envelope(z.looseObject({ evaluation_id: z.string() }));

export const executeResultSchema = envelope(
  z.looseObject({ execution: z.looseObject({ execution_id: z.string() }) }),
);

export const statusResultSchema = envelope(
  z.looseObject({ execution: z.looseObject({ status: z.string() }) }),
);

export const downloadResultSchema = envelope(
  z.looseObject({ output: z.string(), files: z.number().int().nonnegative() }),
);

export const evidenceReceiptSchema = z.looseObject({
  complete: z.boolean(),
  manifest: z.looseObject({
    files: z.array(z.looseObject({ path: z.string(), bytes: z.number().int().nonnegative() })),
  }),
});
