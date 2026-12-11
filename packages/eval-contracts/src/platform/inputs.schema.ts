import { savedCheckpointLimits } from './capture/limits.ts';
import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
export const checkpointReferenceSchema = z
  .object({
    key: z.string().min(1),
    bytes: z.number().int().positive().max(savedCheckpointLimits.metadata),
    sha256: sha256Schema,
  })
  .strict();
/** Hidden names plugin formats require; other dotfiles stay out of uploads. */
export const pluginDotNames = new Set([
  '.claude-plugin',
  '.codex-plugin',
  '.mcp.json',
  '.lsp.json',
]);
const excludedNames = new Set([
  '.git',
  '.malm',
  'node_modules',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.ssh',
  '.aws',
]);
/** Names no plugin or project snapshot loads: dependencies, generated storage and credentials. */
export const excludedFromSnapshot = (name: string) =>
  excludedNames.has(name) || /^\.env(?:\.|$)/u.test(name) || /\.(?:pem|key|p12|pfx)$/iu.test(name);
export const inputPathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      value
        .split('/')
        .every(
          (part) =>
            (/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(part) || pluginDotNames.has(part)) &&
            !['node_modules', '.git', '.env', 'credentials.json', 'auth.json'].includes(part),
        ),
    'Only regular declared files with safe relative paths are accepted.',
  );
export const inputFileSchema = z
  .object({
    path: inputPathSchema,
    bytes: z.number().int().nonnegative(),
    sha256: sha256Schema,
    /** Set when the file had an executable bit, so plugin hooks and binaries keep it. */
    executable: z.literal(true).optional(),
  })
  .strict();
export const inputPlanRequestSchema = z
  .object({
    expected_revision: z.number().int().positive(),
    files: z.array(inputFileSchema),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.files.map((file) => file.path)).size !== value.files.length) {
      context.addIssue({
        code: 'custom',
        message: 'Input paths must be unique.',
      });
    }
  });
export const inputUploadPlanSchema = z
  .object({
    id: resourceIdSchema,
    revision: z.number().int().positive(),
    expires_at: z.iso.datetime(),
    state: z.enum(['open', 'sealed']),
    files: z.array(inputFileSchema),
    completed: z.array(z.number().int().min(0)),
  })
  .strict()
  .superRefine((plan, context) => {
    if (
      new Set(plan.files.map((file) => file.path)).size !== plan.files.length ||
      new Set(plan.completed).size !== plan.completed.length ||
      plan.completed.some((index) => index >= plan.files.length)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Upload plan inventory or completion indexes are invalid.',
      });
    }
  });
export const inputManifestSchema = z
  .object({
    schema_version: z.literal(1),
    org_id: resourceIdSchema,
    evaluation_id: resourceIdSchema,
    revision: z.number().int().positive(),
    upload_id: resourceIdSchema,
    files: z.array(inputFileSchema.extend({ key: z.string().min(1) }).strict()),
  })
  .strict();
export const inputReferenceSchema = z
  .object({
    key: z.string().min(1),
    sha256: sha256Schema,
    bytes: z.number().int().nonnegative(),
    revision: z.number().int().positive(),
  })
  .strict();
