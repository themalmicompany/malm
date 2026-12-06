import { z } from 'zod';

export const hostEnvelopeSchema = z
  .object({ request_id: z.uuid(), event: z.string() })
  .catchall(z.json());
export const hostBodySchema = z.json();
export const hostReplySchema = z.record(z.string(), z.json());
