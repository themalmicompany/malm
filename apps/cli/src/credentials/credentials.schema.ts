import { z } from 'zod';

export const profileIndexSchema = z.array(z.string().min(1));
export const codingClientCredentialSchema = z.object({
  status: z.enum(['available', 'missing', 'unavailable']),
  source: z.enum(['environment', 'credential_store']).optional(),
  value: z.string().optional(),
  cause: z.string().optional(),
});
