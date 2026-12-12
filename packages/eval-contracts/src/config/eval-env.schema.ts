import { z } from 'zod';
import { secretFieldSchema, secretNameSchema, resourceIdSchema } from '@malm/contracts';
import { envName } from './eval-agent.schema.ts';

/** Reference to an organization secret field from an `env` entry. */
export const evalSecretReferenceSchema = z
  .strictObject({
    kind: z.literal('secret'),
    name: secretNameSchema.describe(
      'Name of an organization secret that supplies this credential.',
    ),
    field: secretFieldSchema.describe('Credential field on the secret to deliver.'),
    id: resourceIdSchema
      .optional()
      .describe('Secret ID pinned by setup. Set together with revision.'),
    revision: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Secret revision pinned by setup. Set together with id.'),
  })
  .refine(
    (value) => Boolean(value.id) === Boolean(value.revision),
    'Secret ID and revision must be pinned together.',
  );

/** One entry in `env`: a host environment reference or an organization secret field. */
export const evalEnvValueSchema = z.union(
  [z.strictObject({ kind: z.literal('env'), from_env: envName }), evalSecretReferenceSchema],
  {
    error: (issue) =>
      typeof issue.input === 'string'
        ? 'Replace the plain value with an environment reference: { "kind": "env", "from_env": "NAME" } for a host value, or a secret reference { "kind": "secret", "name": "secret-name", "field": "field" }.'
        : undefined,
  },
);
