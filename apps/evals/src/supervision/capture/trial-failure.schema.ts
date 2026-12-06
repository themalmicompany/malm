import { z } from 'zod';

/** Harbor's ExceptionInfo, as the Python task handoff records it. */
export const harborExceptionSchema = z.looseObject({
  exception_type: z.string().min(1).max(512),
  exception_message: z.string().optional(),
});
