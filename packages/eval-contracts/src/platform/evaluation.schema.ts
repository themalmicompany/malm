import { z } from 'zod';
import {
  authoringEvaluationIdError,
  evalAuthoringEnvValueSchema,
  evalConfigIssues,
  evalConfigSchema,
  evalEnvDescription,
  evaluationNameSchema,
  mtestEvalConfigSchema,
  type EvalConfigDraft,
} from '../config/eval-config.schema.ts';
import { envName } from '../config/eval-agent.schema.ts';
import {
  downloadSourceSchema,
  gitRepositorySourceSchema,
  localSourceSchema,
  marketplaceSourceSchema,
  npmSourceSchema,
  pypiSourceSchema,
} from '../config/eval-source.schema.ts';
import {
  actorSchema,
  isJsonObject,
  jsonObjectSchema,
  jsonValueSchema,
  resourceIdSchema,
} from '@malm/contracts';
import { inputPathSchema } from './inputs.schema.ts';

const operationalEnvironment =
  /^(?:MALM_|DOCKER_|PYTHON|LD_|DYLD_|NPM_CONFIG_|PNPM_|NODE_|GIT_|SSL_CERT_|CURL_CA_BUNDLE$|BASH_ENV$|ENV$|PATH$|HOME$|SHELL$|CDPATH$|ANTHROPIC_BASE_URL$|OPENAI_BASE_URL$)/u;
const hostedGitIssues = (config: EvalConfigDraft, context: z.RefinementCtx) => {
  if (config.source?.kind === 'git-repository' && config.interface.kind !== 'plugin') {
    context.addIssue({
      code: 'custom',
      path: ['source', 'kind'],
      message:
        'Git repository sources load plugins only on this server. Publish the CLI or MCP server package and use source.kind npm, or upload a built executable with source.kind local.',
    });
  }
};
const hostedConfigIssues = (config: EvalConfigDraft, context: z.RefinementCtx) => {
  for (const [name] of Object.entries(config.env ?? {})) {
    if (operationalEnvironment.test(name)) {
      context.addIssue({
        code: 'custom',
        path: ['env', name],
        message: 'Hosted configuration cannot override worker runtime or gateway settings.',
      });
    }
  }
  if (config.source?.kind === 'local' && !inputPathSchema.safeParse(config.source.path).success) {
    context.addIssue({
      code: 'custom',
      path: ['source'],
      message:
        'Hosted local sources require an executable file or plugin folder with a safe input-relative path.',
    });
  }
  hostedGitIssues(config, context);
};
/** Stored and runtime configuration, including internal MTEST observations. */
export const hostedEvalConfigSchema = mtestEvalConfigSchema.superRefine(hostedConfigIssues);
/** Canonical authoring schema URL, used as the generated JSON Schema `$id`. */
export const evaluationSchemaUrl = 'https://docs.malmhq.com/schemas/eval/v1.json';
const hostedSourceKinds = 'npm, pypi, local, download, git-repository or marketplace';
const sourceKindSchema = z.object({ kind: z.string() });
const sourceKind = (input: unknown) => {
  const parsed = sourceKindSchema.safeParse(input);
  return parsed.success ? parsed.data.kind : undefined;
};
/** Hosted Git sources load plugin files; they never build. */
const hostedGitRepositorySourceSchema = gitRepositorySourceSchema.omit({ build: true });
/** Only the sources hosted setup accepts. Stored configurations keep the full union. */
const evaluationAuthoringSourceSchema = z.discriminatedUnion(
  'kind',
  [
    npmSourceSchema,
    pypiSourceSchema,
    localSourceSchema,
    downloadSourceSchema,
    hostedGitRepositorySourceSchema,
    marketplaceSourceSchema,
  ],
  {
    error: (issue) => {
      switch (sourceKind(issue.input)) {
        case 'go':
        case 'cargo':
          return "Go and Cargo sources aren't supported on the local server yet; use npm, PyPI or an uploaded local executable.";
        case undefined:
        default:
          return `Choose a source kind that hosted evaluation installs: ${hostedSourceKinds}.`;
      }
    },
  },
);
/** Authoring-only marker kept in the local eval.json and stripped from the synchronized definition. */
export const evaluationAuthoringMarkersSchema = z.object({
  $schema: z
    .string()
    .optional()
    .describe(
      'Optional JSON Schema URL for editor validation. Authoring-only; the synchronized definition omits it.',
    ),
});
/** Drop the editor marker so the request body and stored definition stay identical. */
const stripAuthoringMarkers = (value: Record<string, unknown>): unknown => {
  const config = { ...value };
  delete config['$schema'];
  return config;
};
/** Fields shared by the request body and the authored eval.json. */
const hostedSetupShape = {
  ...evalConfigSchema.shape,
  source: evaluationAuthoringSourceSchema.optional(),
  ...evaluationAuthoringMarkersSchema.shape,
};
/**
 * Config accepted in a create/update request body and stored in the pending setup
 * operation. The server still assigns `evaluation_id` and connection pins still travel
 * here; the CLI merges them from `.malm/eval.lock.json`. Editor markers are stripped.
 */
const hostedSetupConfigSchema = z
  .object({
    ...hostedSetupShape,
    evaluation_id: evalConfigSchema.shape.evaluation_id.optional(),
  })
  .strict()
  .superRefine(evalConfigIssues)
  .superRefine(hostedConfigIssues);
export const evaluationRequestConfigSchema = z
  .object({
    ...hostedSetupShape,
    evaluation_id: evalConfigSchema.shape.evaluation_id.optional(),
  })
  .strict()
  .transform(stripAuthoringMarkers)
  .pipe(hostedSetupConfigSchema);

/**
 * Authored `eval.json`. The user writes everything except the server-assigned
 * `evaluation_id` and connection pins, which live in `.malm/eval.lock.json`;
 * a file that still carries either is rejected with an actionable message.
 */
export const evaluationSetupConfigSchema = z
  .object({
    ...hostedSetupShape,
    env: z.record(envName, evalAuthoringEnvValueSchema).describe(evalEnvDescription).optional(),
    evaluation_id: z.never({ error: authoringEvaluationIdError }).optional(),
  })
  .strict()
  .transform(stripAuthoringMarkers)
  .pipe(hostedSetupConfigSchema);

const withoutServerOwnedProperties = (properties: z.infer<typeof jsonObjectSchema>) => {
  const stripped: typeof properties = {};
  for (const [key, entry] of Object.entries(properties)) {
    // connection_check is accepted but unpublished until the local server can run it.
    if (key === 'evaluation_id' || key === 'connection_check') {
      continue;
    }
    if ((key === 'id' || key === 'version') && 'name' in properties && 'field' in properties) {
      continue;
    }
    stripped[key] = entry;
  }
  return stripped;
};
/**
 * Removes the server-owned fields from a generated authoring schema: the top-level
 * `evaluation_id` and the connection `id`/`version` pins. The parsers still reject
 * them; only the published documentation surface omits them.
 */
const withoutServerOwnedFields = (
  value: z.infer<typeof jsonValueSchema>,
): z.infer<typeof jsonValueSchema> => {
  if (Array.isArray(value)) {
    return value.map(withoutServerOwnedFields);
  }
  if (!isJsonObject(value)) {
    return value;
  }
  const properties = value['properties'];
  const next = isJsonObject(properties)
    ? { ...value, properties: withoutServerOwnedProperties(properties) }
    : value;
  return Object.fromEntries(
    Object.entries(next).map(([key, entry]) => [key, withoutServerOwnedFields(entry)]),
  );
};

/**
 * JSON Schema published for the authoring file. The server-owned `evaluation_id`
 * and connection pins live in `.malm/eval.lock.json`, so they stay rejected at
 * runtime but are omitted from this surface.
 */
export const evaluationAuthoringJsonSchema = () =>
  jsonObjectSchema.parse(
    withoutServerOwnedFields(
      jsonValueSchema.parse(
        z.toJSONSchema(evaluationSetupConfigSchema, { target: 'draft-2020-12', io: 'input' }),
      ),
    ),
  );

const evaluationInputSchema = z
  .object({
    // shortcut: installed CLIs still send this copy of config.name; remove it with the next CLI release and a MIN_CLI_VERSION bump.
    name: evaluationNameSchema.optional(),
    config: evaluationRequestConfigSchema,
  })
  .strict();
const nameMatchesConfig = (
  value: { name?: string | undefined; config: { name: string } },
  context: z.RefinementCtx,
) => {
  if (value.name !== undefined && value.name !== value.config.name) {
    context.addIssue({
      code: 'custom',
      path: ['name'],
      message: 'The evaluation name must match config.name.',
    });
  }
};
export const evaluationWriteSchema = evaluationInputSchema
  .superRefine(nameMatchesConfig)
  .transform((value) => ({ name: value.config.name, config: value.config }));
export const evaluationUpdateSchema = evaluationInputSchema
  .extend({ expected_revision: z.number().int().positive() })
  .superRefine(nameMatchesConfig)
  .transform((value) => ({
    name: value.config.name,
    config: value.config,
    expected_revision: value.expected_revision,
  }));
export const evaluationSchema = z
  .object({
    id: resourceIdSchema,
    org_id: resourceIdSchema,
    name: z.string(),
    config: hostedEvalConfigSchema,
    revision: z.number().int().positive(),
    created_by: actorSchema,
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  })
  .strict();
export const evaluationListItemSchema = evaluationSchema.omit({ config: true });
export const evaluationListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .max(512)
      .optional(),
  })
  .strict();
export const evaluationListSchema = z
  .object({
    items: z.array(evaluationListItemSchema).max(100),
    next_cursor: evaluationListQuerySchema.shape.cursor.unwrap().nullable(),
  })
  .strict();
