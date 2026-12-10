import { z } from 'zod';
import { resourceIdSchema } from '@malm/contracts';
import {
  evalConnectionReferenceSchema,
  evaluationRequestConfigSchema,
  evaluationSetupConfigSchema,
  inputFileSchema,
  inputReferenceSchema,
  sha256Schema,
  inputPathSchema,
} from '@malm/eval-contracts';

type SetupOptionValues = {
  init: boolean;
  refreshConnections: boolean;
  input: string[];
  inputManifest?: string | undefined;
  evaluation?: string | undefined;
  resume: boolean;
  interface?: string | undefined;
  source?: string | undefined;
  url?: string | undefined;
};

const starterFlagsWithoutInit = (value: SetupOptionValues) =>
  !value.init && Boolean(value.interface || value.source || value.url);
const initWithSynchronization = (value: SetupOptionValues) =>
  value.init &&
  Boolean(
    value.resume ||
    value.evaluation ||
    value.input.length ||
    value.inputManifest ||
    value.refreshConnections,
  );
const setupConflictRules: Array<[(value: SetupOptionValues) => boolean, string]> = [
  [starterFlagsWithoutInit, '--interface, --source and --url shape the starter and need --init.'],
  [
    initWithSynchronization,
    '--init creates a local draft; do not combine it with synchronization or recovery options.',
  ],
  [
    (value) => value.resume && value.refreshConnections,
    'Resume preserves frozen connection pins. Finish or reconcile it before refreshing connections.',
  ],
  [
    (value) => Boolean(value.inputManifest) && value.input.length > 0,
    'Use either --input or --input-manifest, not both.',
  ],
];
const setupConflicts = (value: SetupOptionValues) =>
  setupConflictRules.filter(([conflicts]) => conflicts(value)).map(([, message]) => message);

export const setupOptionsSchema = z
  .object({
    init: z.boolean().default(false),
    refreshConnections: z.boolean().default(false),
    config: z.string().min(1).optional(),
    input: z.array(z.string()).default([]),
    inputManifest: z.string().min(1).optional(),
    evaluation: resourceIdSchema.optional(),
    resume: z.boolean().default(false),
    interface: z.string().optional(),
    source: z.string().optional(),
    url: z.string().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    for (const message of setupConflicts(value)) {
      context.addIssue({ code: 'custom', message });
    }
  });
export const setupBindingSchema = z
  .object({
    origin: z.string(),
    profile: z.string(),
    organization_id: resourceIdSchema,
  })
  .strict();

/** Server + organization scope for the eval lock; the local profile label is not part of the key. */
export const evalLockScopeSchema = z
  .object({
    origin: z.string(),
    organization_id: resourceIdSchema,
  })
  .strict();

/** One pinned connection: the authored reference plus the server-assigned id and revision. */
export const connectionPinSchema = z
  .object({
    name: evalConnectionReferenceSchema.shape.name,
    field: evalConnectionReferenceSchema.shape.field,
    id: resourceIdSchema,
    revision: z.number().int().positive(),
  })
  .strict();

/** One committed lock entry: the server-assigned values for a server, organization and config file. */
export const evalLockEntrySchema = evalLockScopeSchema
  .extend({
    /** Basename of the `eval.json` this entry describes, so sibling configurations stay separate. */
    config: z.string().min(1),
    evaluation_id: resourceIdSchema,
    revision: z.number().int().positive(),
    config_sha256: sha256Schema,
    input_reference: inputReferenceSchema,
    files: z.array(inputFileSchema),
    /** Environment connection pins, keyed by environment variable name. */
    connections: z.record(z.string(), connectionPinSchema),
    /** Observation connection pins, keyed by scenario id. */
    observations: z.record(z.string(), connectionPinSchema),
  })
  .strict();

/** `.malm/eval.lock.json`: committed by the user, one entry per (origin, organization_id, config). */
export const evalLockSchema = z
  .object({
    schema_version: z.literal(1),
    entries: z.array(evalLockEntrySchema),
  })
  .strict();

export const setupOperationSchema = evalLockScopeSchema
  .extend({
    schema_version: z.literal(1),
    /** Local account label for recovery guidance; never written to the committed lock. */
    profile: z.string(),
    config_path: z.string(),
    /** The config sent to the server: authoring fields plus merged connection pins. */
    config: evaluationRequestConfigSchema,
    /** The authored config as written, without pins, for resume verification. */
    authored_config: evaluationSetupConfigSchema,
    files: z.array(inputFileSchema),
    stage: z.enum(['definition', 'inputs']),
    evaluation_id: resourceIdSchema.nullable(),
    expected_revision: z.number().int().positive().nullable(),
    upload_id: resourceIdSchema.nullable(),
  })
  .strict();
export const uploadFileReplySchema = z
  .object({ uploaded: z.number().int().min(0), sha256: sha256Schema })
  .strict();

export const inputInventorySchema = z
  .object({
    files: z
      .array(inputPathSchema)
      .refine((files) => new Set(files).size === files.length, 'Select each input once.'),
  })
  .strict();
