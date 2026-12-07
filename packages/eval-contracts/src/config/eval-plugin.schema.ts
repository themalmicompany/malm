import { z } from 'zod';
import { executableName, text } from './eval-source.schema.ts';

export const pluginFormatSchema = z.enum(['claude', 'codex', 'opencode', 'agent-plugins']);
export type PluginFormat = z.infer<typeof pluginFormatSchema>;
/** The plugin formats each coding agent loads natively; no format is ever converted. */
export const agentPluginFormats: Record<'claude' | 'codex' | 'opencode', PluginFormat[]> = {
  claude: ['claude'],
  codex: ['codex', 'agent-plugins'],
  opencode: ['opencode'],
};
export const pluginInterfaceSchema = z
  .object({
    kind: z.literal('plugin'),
    format: pluginFormatSchema
      .optional()
      .describe(
        'Plugin package format. When omitted, Malm detects it from the package files; set it if detection is ambiguous.',
      ),
    entry: text
      .optional()
      .describe(
        'OpenCode module entry relative to the plugin root, when the package has no main export.',
      ),
    commands: z
      .array(executableName)
      .min(1)
      .refine(
        (commands) => new Set(commands).size === commands.length,
        'Plugin commands must be unique.',
      )
      .refine(
        (commands) =>
          !commands.some((command) =>
            [
              'node',
              'npm',
              'npx',
              'pnpm',
              'sh',
              'bash',
              'python',
              'python3',
              'codex',
              'claude',
              'opencode',
            ].includes(command),
          ),
        'Plugin recording must not wrap coding-agent or runtime executables.',
      )
      .optional()
      .describe(
        'Plugin CLI executables to record. Do not select coding-agent or runtime executables.',
      ),
  })
  .strict();
