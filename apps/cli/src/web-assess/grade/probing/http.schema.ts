import { z } from 'zod';

export const responseObservationSchema = z.custom<{
  url: string;
  status: number;
  contentType?: string;
  linkHeader?: string;
  body: string;
  requestHeaders: Array<{ name: string; value: string }>;
}>();

export const probeResultSchema = z.custom<
  z.infer<typeof responseObservationSchema> | { blockedUrl: string }
>();
