import { z } from 'zod';
import {
  controllerScopeSchema,
  controllerActionClaimSchema,
  kubernetesEnvironmentSchema,
  sha256Schema,
} from '@malm/eval-contracts';
import {
  controllerCredentialPolicySchema,
  controllerModelScopeSchema,
} from '../../model-gateway/gateway.schema.ts';
import { malmStoreReferenceSchema } from '../../../secrets/policy.schema.ts';

export const controllerTargetCredentialsSchema = z
  .object({
    scope: z.union([controllerScopeSchema, controllerActionClaimSchema]),
    config_sha256: sha256Schema,
    environment: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), z.string().max(65536)),
    candidate_env: z.array(z.string()).max(64),
    secrets: z.array(z.string().max(65536)).max(64),
    policy: z
      .array(
        controllerCredentialPolicySchema.extend({
          vault: malmStoreReferenceSchema.optional(),
        }),
      )
      .max(64),
    egress: kubernetesEnvironmentSchema.shape.egress.unwrap(),
  })
  .strict()
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value)) <= 512 * 1024,
    'Target credentials exceed their private runtime allowance.',
  );

export const controllerModelNonceFactSchema = z
  .object({
    scope: controllerModelScopeSchema,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    base_url: z.url(),
    ca_sha256: sha256Schema,
  })
  .strict();
