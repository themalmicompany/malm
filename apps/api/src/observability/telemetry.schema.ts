import { z } from 'zod';

export const runtimeTelemetrySchema = z.object({
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.url().optional(),
  OTEL_SERVICE_VERSION: z
    .string()
    .regex(/^[a-zA-Z0-9._-]{1,80}$/u)
    .default('development'),
  OTEL_DEPLOYMENT_ENVIRONMENT: z.string().min(1).default('development'),
  OTEL_TRACES_SAMPLER_ARG: z.coerce.number().min(0).max(1).default(0.1),
});
