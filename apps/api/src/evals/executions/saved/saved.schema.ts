import { z } from 'zod';

export const savedAdmissionOutcomeSchema = z.object({
  outcome: z.enum(['accepted', 'current', 'retired']),
});
