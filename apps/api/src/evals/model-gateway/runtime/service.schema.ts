import { z } from 'zod';
import { otlpEndpointSchema } from '@malm/contracts';
import { blankIsUnset } from '../../../env.schema.ts';
import { modelPriceSyncSchema } from '../prices.schema.ts';

/** Environment for the private model gateway process. */
export const modelGatewayServiceConfigSchema = z.object({
  DISPATCH_DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  MODEL_DATABASE_URL: blankIsUnset(z.url()),
  MODEL_GATEWAY_CONFIG_FILE: z.string().optional(),
  MODEL_PRICE_SYNC: modelPriceSyncSchema,
  LOCAL_PLAN_SECRETS: z.enum(['0', '1']).default('0'),
  CONTROL_HOST: z.string().default('0.0.0.0'),
  CONTROL_PORT: z.coerce.number().int().min(1).max(65535).default(3110),
  PRIVATE_TLS_KEY_FILE: z.string().startsWith('/var/lib/malm-private/tls/'),
  PRIVATE_TLS_CERT_FILE: z.string().startsWith('/var/lib/malm-private/tls/'),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: otlpEndpointSchema.optional(),
});
