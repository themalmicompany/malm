import { z } from 'zod';
import { sha256Schema } from '../platform/inputs.schema.ts';

import {
  evalSourceSchema,
  mcpHttpInterfaceSchema,
  pluginFormatSchema,
} from '../config/eval-config.schema.ts';
import { executableName } from '../config/eval-source.schema.ts';

// Preparation output retained by the run and shared by its trials.

const text = z.string().min(1);
const identitySchema = z
  .object({
    name: text,
    version: text.optional(),
    sha256: sha256Schema
      .describe('Checksum of the retained candidate artifact, when available.')
      .optional(),
    commit: text.describe('Resolved Git commit, when applicable.').optional(),
    source: evalSourceSchema
      .describe('Where a plugin was loaded from; `sha256` is the digest of what loaded.')
      .optional(),
  })
  .strict();

const cliInspectionSchema = z.object({ kind: z.literal('cli'), command: text }).strict();
export const mcpToolListSchema = z
  .object({
    tools: z.array(z.object({ name: text, description: z.string().optional() }).strict()),
  })
  .strict();
export const preparedMcpInspectionSchema = mcpToolListSchema
  .extend({
    kind: z.literal('mcp'),
    discovery: z.enum(['completed', 'deferred']).optional(),
    discovery_reason: z
      .literal('pod-credential-boundary')
      .describe('Discovery was deferred to keep target credentials out of preparation run pods.')
      .optional(),
  })
  .strict();

export const preparedEvalRuntimeSchema = z
  .object({
    kind: z.literal('docker'),
    image: text.describe(
      'Locally available evaluation image containing all selected agents, runtime dependencies and the candidate when installed locally.',
    ),
    image_id: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .describe(
        'Immutable local Docker image ID. Execution verifies the image reference resolves to this ID before use.',
      ),
    platform: z.enum(['linux/amd64', 'linux/arm64']),
    agent_installations: z
      .array(text)
      .min(1)
      .describe('Installed agent names and versions selected during preparation.'),
    cli_recorder: z
      .object({
        protocol: z.literal('cli_recorder_v1'),
        commands: z
          .array(executableName)
          .min(1)
          .refine((commands) => new Set(commands).size === commands.length),
        script_sha256: sha256Schema,
        base_image_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
      })
      .strict()
      .optional(),
    working_directory: z
      .string()
      .regex(/^\//u)
      .describe('Absolute directory inside the image from which the candidate is launched.'),
  })
  .strict()
  .describe(
    'Prepared evaluation environment shared by every trial. Candidate and coding-agent installation belong to preparation; per-trial configuration and credential injection belong to execution.',
  );

const localRuntimeFields = {
  source: evalSourceSchema
    .optional()
    .describe('Source and build settings used for this preparation; no resolved credentials.'),
  runtime: preparedEvalRuntimeSchema,
  command: text.describe(
    'Executable available in the prepared runtime; never a shell command line.',
  ),
  args: z.array(z.string()).describe('Launch arguments. Must not contain resolved secrets.'),
};

const httpServerSchema = mcpHttpInterfaceSchema;
const preparedCliCandidateSchema = z
  .object({
    kind: z.literal('cli'),
    identity: identitySchema,
    inspection: cliInspectionSchema,
    ...localRuntimeFields,
  })
  .strict();
const preparedMcpStdioCandidateSchema = z
  .object({
    kind: z.literal('mcp-stdio'),
    identity: identitySchema,
    inspection: preparedMcpInspectionSchema,
    name: text.describe('MCP server name used by the agent.'),
    ...localRuntimeFields,
  })
  .strict();
const preparedMcpHttpCandidateSchema = z
  .object({
    kind: z.literal('mcp-http'),
    runtime: preparedEvalRuntimeSchema,
    identity: identitySchema,
    inspection: preparedMcpInspectionSchema,
    name: httpServerSchema.shape.server_name,
    url: httpServerSchema.shape.url,
    auth: httpServerSchema.shape.auth,
  })
  .strict();
export const pluginInspectionSchema = z
  .object({
    kind: z.literal('plugin'),
    skills: z.array(text),
    mcp_servers: z.array(text),
    extensions: z.array(text),
  })
  .strict();
const preparedPluginCandidateSchema = z
  .object({
    kind: z.literal('plugin'),
    identity: identitySchema,
    source: evalSourceSchema,
    runtime: preparedEvalRuntimeSchema,
    format: pluginFormatSchema,
    root: text,
    entry: text.optional(),
    inspection: pluginInspectionSchema,
  })
  .strict();

export const preparedEvalCandidateSchema = z.discriminatedUnion('kind', [
  preparedCliCandidateSchema,
  preparedMcpStdioCandidateSchema,
  preparedMcpHttpCandidateSchema,
  preparedPluginCandidateSchema,
]);

export type PreparedEvalCandidate = z.infer<typeof preparedEvalCandidateSchema>;
export type PreparedEvalRuntime = z.infer<typeof preparedEvalRuntimeSchema>;
