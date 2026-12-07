import { z } from 'zod';
import { sha256Schema } from '../platform/inputs.schema.ts';
import { connectionFieldSchema, connectionNameSchema, resourceIdSchema } from '@malm/contracts';
import { executableName, text } from './eval-source.schema.ts';
import { sequenceRequirementSchema, validateCallSequence } from './eval-sequence.schema.ts';
import { pluginInterfaceSchema } from './eval-plugin.schema.ts';
export { agentPluginFormats, pluginFormatSchema, type PluginFormat } from './eval-plugin.schema.ts';

import { envName } from './eval-agent.schema.ts';
export {
  envName,
  evalAgentSchema,
  evalAuthMethodSchema,
  type EvalAgent,
  type EvalAuthMethod,
} from './eval-agent.schema.ts';

/** Reference to an organization connection field from an `env` entry. */
export const evalConnectionReferenceSchema = z
  .strictObject({
    kind: z.literal('connection'),
    name: connectionNameSchema.describe(
      'Name of an organization connection that supplies this credential.',
    ),
    field: connectionFieldSchema.describe('Credential field on the connection to deliver.'),
    id: resourceIdSchema
      .optional()
      .describe('Connection ID pinned by setup. Set together with revision.'),
    revision: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Connection revision pinned by setup. Set together with id.'),
  })
  .refine(
    (value) => Boolean(value.id) === Boolean(value.revision),
    'Connection ID and revision must be pinned together.',
  );

/** One entry in `env`: a host environment reference or an organization connection field. */
export const evalEnvValueSchema = z.union(
  [z.strictObject({ kind: z.literal('env'), from_env: envName }), evalConnectionReferenceSchema],
  {
    error: (issue) =>
      typeof issue.input === 'string'
        ? 'Replace the plain value with an environment reference: { "kind": "env", "from_env": "NAME" } for a host value, or a connection reference { "kind": "connection", "name": "connection-name", "field": "field" }.'
        : undefined,
  },
);

/** A value matcher used by `expect.output[]` and MCP `match.arguments[]`. */
const valuePath = z.array(z.string());
const equalsValueMatcherSchema = z
  .strictObject({
    kind: z.literal('equals'),
    path: valuePath.describe('Path to the compared value, such as ["status"].'),
    value: z.json().describe('Expected JSON value at this path.'),
  })
  .describe(
    'The value at this path equals the expected value. In `expect.output`, the call output must be valid JSON.',
  );
const sameAsValueMatcherSchema = z
  .strictObject({
    kind: z.literal('same-as'),
    path: valuePath.describe('Path to the compared value, such as ["status"].'),
    requirement_id: text.describe('ID of an earlier CLI, MCP or tool requirement.'),
    from: z.enum(['arguments', 'output']).describe('Compare against call arguments or output.'),
    from_path: valuePath.describe('Path into the referenced call argument or output.'),
  })
  .describe(
    'The value at this path matches a value from an earlier call. In `expect.output`, the call output must be valid JSON, and so must the earlier call output when `from` is `output`.',
  );
export const valueMatcherSchema = z.discriminatedUnion('kind', [
  equalsValueMatcherSchema,
  sameAsValueMatcherSchema,
]);
export type ValueMatcher = z.infer<typeof valueMatcherSchema>;

const requirementFields = { id: text, description: text.optional() };
const longOption = z
  .string()
  .regex(/^--[a-zA-Z][a-zA-Z0-9-]*$/u, 'Use a long option such as --name.');
const cliRequirementSchema = z
  .object({
    ...requirementFields,
    kind: z.literal('cli'),
    match: z
      .object({
        any_of: z
          .array(
            z
              .object({
                prefix: z.array(text).min(1).describe('Observed command and leading arguments.'),
                flags: z
                  .array(longOption)
                  .min(1)
                  .optional()
                  .describe(
                    'Long options that must be present as their own word. The value is not checked, so `--coerce v2` matches `--coerce`. Short aliases such as `-r` never match.',
                  ),
                options: z
                  .record(longOption, text)
                  .optional()
                  .describe(
                    'Long options that must carry the given value, as `--name value` or `--name=value`. The next word is read as the value. Short aliases such as `-r` never match.',
                  ),
              })
              .strict(),
          )
          .min(1),
      })
      .strict()
      .describe(
        'At least one observed invocation must match an alternative and satisfy every expectation.',
      ),
    expect: z
      .object({
        exit_code: z.number().int().optional(),
        output_contains: z.array(text).min(1).optional(),
        output: z.array(valueMatcherSchema).min(1).optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.exit_code !== undefined ||
          value.output_contains !== undefined ||
          value.output !== undefined,
        { error: 'Add exit_code, output_contains or output to expect.' },
      ),
  })
  .strict();
const mcpRequirementSchema = z
  .object({
    ...requirementFields,
    kind: z.literal('mcp'),
    match: z
      .object({
        server: text.optional(),
        tool: z.union([text, z.array(text).min(1)]),
        arguments: z.array(valueMatcherSchema).min(1).optional(),
      })
      .strict()
      .describe(
        'At least one call matching the tool (or any listed alternative) and specified input fields must satisfy every expectation.',
      ),
    expect: z
      .object({
        success: z.boolean().optional(),
        output_contains: z.array(text).min(1).optional(),
        output: z.array(valueMatcherSchema).min(1).optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.success !== undefined ||
          value.output !== undefined ||
          value.output_contains !== undefined,
        { error: 'Add success, output or output_contains to expect.' },
      ),
  })
  .strict();
const toolRequirementSchema = mcpRequirementSchema
  .extend({
    kind: z.literal('tool'),
    match: mcpRequirementSchema.shape.match.omit({ server: true }),
  })
  .strict();
const fileRequirementSchema = z
  .object({
    ...requirementFields,
    kind: z.literal('file'),
    path: text,
    expect: z
      .object({
        exists: z.boolean().optional(),
        nonempty: z.boolean().optional(),
        sha256: sha256Schema.optional(),
      })
      .strict()
      .refine(
        (value) => Object.keys(value).length > 0,
        'Add exists, nonempty or sha256 to expect.',
      ),
  })
  .strict();
const callLimitRequirementSchema = z
  .object({
    ...requirementFields,
    kind: z.literal('call-limit'),
    max_calls: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Maximum task-phase calls to the evaluated CLI, MCP or plugin interface. Help calls and retries count; unrelated shell commands and debrief actions do not.',
      ),
  })
  .strict();

export const evalRequirementSchema = z.discriminatedUnion('kind', [
  cliRequirementSchema,
  mcpRequirementSchema,
  toolRequirementSchema,
  fileRequirementSchema,
  callLimitRequirementSchema,
  sequenceRequirementSchema,
]);

export const cliInterfaceSchema = z
  .object({
    kind: z.literal('cli'),
    command: executableName,
    readiness_args: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        'Arguments for an offline, read-only readiness command, such as ["--version"]. Runs as the trial user without network access or credentials during preparation. Omit only when the CLI has no supported offline probe.',
      ),
  })
  .strict();
export const mcpStdioInterfaceSchema = z
  .object({
    kind: z.literal('mcp-stdio'),
    server_name: text.describe('Server name the agent uses; MCP calls are attributed to it.'),
    command: text.describe('Executable that starts the local server process.'),
    args: z.array(z.string()).optional().describe('Arguments passed to the server command.'),
  })
  .strict();
export const mcpHttpInterfaceSchema = z
  .object({
    kind: z.literal('mcp-http'),
    server_name: text.describe('Server name the agent uses; MCP calls are attributed to it.'),
    url: z.url().describe('HTTPS endpoint of the remote MCP server.'),
    auth: z
      .strictObject({
        header: text.describe('HTTP header that carries the credential, usually Authorization.'),
        key_env: envName.describe(
          'Environment variable holding the API key. Reference it from env; never store the value here.',
        ),
        prefix: z
          .string()
          .optional()
          .describe('Optional value prepended to the credential, such as "Bearer ".'),
      })
      .optional()
      .describe('Optional header authentication for the remote server.'),
  })
  .strict();
export const evalMcpInterfaceSchema = z.union([mcpStdioInterfaceSchema, mcpHttpInterfaceSchema]);
export type EvalMcpInterface = z.infer<typeof evalMcpInterfaceSchema>;
export const evalInterfaceSchema = z.discriminatedUnion('kind', [
  cliInterfaceSchema,
  mcpStdioInterfaceSchema,
  mcpHttpInterfaceSchema,
  pluginInterfaceSchema,
]);

/** Reference checks shared by the authored, stored and internal MTEST requirement lists. */
export const validateRequirementReferences = (
  requirements: readonly (
    | EvalAuthoringRequirement
    | {
        readonly id: string;
        readonly kind: 'linear-observation';
        readonly description?: string | undefined;
      }
  )[],
  context: z.RefinementCtx,
): void => {
  const ids = new Set<string>();
  requirements.forEach((requirement, index) => {
    if (ids.has(requirement.id)) {
      context.addIssue({
        code: 'custom',
        path: [index, 'id'],
        message: `Duplicate requirement ID "${requirement.id}". Give each requirement in this scenario a unique ID.`,
      });
    }
    ids.add(requirement.id);
  });
  requirements.forEach((requirement, index) => {
    if (requirement.kind === 'sequence') {
      validateCallSequence(requirement, requirements, context, index);
      return;
    }
    if (
      requirement.kind === 'file' ||
      requirement.kind === 'call-limit' ||
      requirement.kind === 'linear-observation'
    ) {
      return;
    }
    const matchers = [
      ...(requirement.expect.output ?? []),
      ...(requirement.kind !== 'cli' ? (requirement.match.arguments ?? []) : []),
    ];
    matchers.forEach((matcher) => {
      if (matcher.kind !== 'same-as') {
        return;
      }
      const target = requirements.find((entry) => entry.id === matcher.requirement_id);
      if (
        !target ||
        target.kind === 'file' ||
        target.kind === 'call-limit' ||
        target.kind === 'sequence' ||
        requirements.indexOf(target) >= index
      ) {
        context.addIssue({
          code: 'custom',
          path: [index],
          message: `Reference "${matcher.requirement_id}" must name an earlier CLI, MCP or tool requirement. References select one unambiguous call and do not enforce execution order.`,
        });
      }
    });
  });
};

/** A scenario's deterministic checks; IDs stay unique within the scenario. */
export const evalRequirementsSchema = z
  .array(evalRequirementSchema)
  .superRefine((requirements, context) => {
    validateRequirementReferences(requirements, context);
  });

export const evaluationExpectationSchema = z
  .strictObject({ id: text, text: z.string().regex(/\S/u) })
  .describe('A post-task AI-reviewed expectation for the finished trial.');
const evaluationExpectationsSchema = z
  .array(evaluationExpectationSchema)
  .superRefine((expectations, context) => {
    const ids = new Set<string>();
    expectations.forEach((expectation, index) => {
      if (ids.has(expectation.id)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: 'Expectation IDs must be unique within the scenario.',
        });
      }
      ids.add(expectation.id);
    });
  })
  .optional()
  .describe(
    'Post-task AI-reviewed expectations that contribute to scenario verdicts and execution pass rates. A separate reviewer reviews each one against a snapshot of the finished trial.',
  );

/** The scenario fields shared by the authored and internal MTEST schemas. */
export const evalScenarioFields = {
  id: text,
  prompt: text,
  expectations: evaluationExpectationsSchema,
  preparation: z
    .object({
      directory: text
        .optional()
        .describe(
          'Relative path to one folder beside eval.json; its contents are copied into the trial working directory before the task. setup.sh and .malm-preparation.sh are reserved at its root.',
        ),
      script: text
        .optional()
        .describe(
          'Relative path to a Bash script that runs in the trial working directory before the task starts.',
        ),
    })
    .strict()
    .refine((value) => value.directory !== undefined || value.script !== undefined, {
      error: 'Add preparation.directory or preparation.script.',
    })
    .optional(),
  requirements: evalRequirementsSchema.optional(),
};

/** A scenario must check something: at least one requirement or expectation. */
export const validateScenarioCoverage = (
  scenario: {
    readonly requirements?: readonly { readonly id: string }[] | undefined;
    readonly expectations?: readonly unknown[] | undefined;
  },
  context: z.RefinementCtx,
): void => {
  if ((scenario.requirements?.length ?? 0) === 0 && (scenario.expectations?.length ?? 0) === 0) {
    context.addIssue({
      code: 'custom',
      path: ['requirements'],
      message: 'Add at least one requirement or expectations[] to this scenario.',
    });
  }
};

export const evalScenarioSchema = z
  .object(evalScenarioFields)
  .strict()
  .superRefine((scenario, context) => {
    validateScenarioCoverage(scenario, context);
  });

export type EvalAuthoringRequirement = z.infer<typeof evalRequirementSchema>;
export type EvalAuthoringInterface = z.infer<typeof evalInterfaceSchema>;
export const isMcpInterface = (value: { readonly kind: string }): value is EvalMcpInterface =>
  value.kind === 'mcp-stdio' || value.kind === 'mcp-http';
