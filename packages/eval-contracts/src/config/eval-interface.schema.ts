import { z } from 'zod';
import { executableName, text } from './eval-source.schema.ts';
import { pluginInterfaceSchema } from './eval-plugin.schema.ts';
import { envName } from './eval-agent.schema.ts';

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

export const isMcpInterface = (value: { readonly kind: string }): value is EvalMcpInterface =>
  value.kind === 'mcp-stdio' || value.kind === 'mcp-http';
