import { z } from 'zod';
import { secretNameSchema, resourceIdSchema } from '@malm/contracts';
import { envName } from './eval-agent.schema.ts';

/** Reference to an organization secret from an `env` entry: `{ "secret": "<name>" }`. */
export const evalSecretReferenceSchema = z
  .strictObject({
    secret: secretNameSchema.describe(
      'Name of an organization trial secret whose value this variable receives.',
    ),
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

/** Error for a plain string where an `env` entry needs a reference. */
export const plainEnvValueError =
  'Replace the plain value with an environment reference: { "kind": "env", "from_env": "NAME" } for a host value, or a secret reference { "secret": "secret-name" }.';

/** One entry in `env`: a host environment reference or an organization secret. */
export const evalEnvValueSchema = z.union(
  [z.strictObject({ kind: z.literal('env'), from_env: envName }), evalSecretReferenceSchema],
  {
    error: (issue) => (typeof issue.input === 'string' ? plainEnvValueError : undefined),
  },
);
