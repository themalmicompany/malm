import { z } from 'zod';
import { text } from './eval-source.schema.ts';

export const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u);
/** How a saved execution authenticated; plan sessions stay separate from billed API keys. */
export const evalAuthMethodSchema = z.enum(['api-key', 'chatgpt-plan', 'claude-plan']);
export type EvalAuthMethod = z.infer<typeof evalAuthMethodSchema>;
const apiKeyAuthSchema = z
  .object({
    kind: z.literal('api-key', {
      error:
        'Model execution requires API-key authentication. Use auth: { kind: "api-key", key_env: "PROVIDER_API_KEY" } and explicitly approve paid API usage.',
    }),
    key_env: envName,
  })
  .strict();
const opencodeModel = z
  .string()
  .regex(/^[^\s/]+\/\S+$/u, 'Use provider/model for OpenCode.')
  .describe(
    'OpenCode provider/model identifier. Supply provider credentials through env; custom providers require OpenCode configuration.',
  );
const agentSchema = <T extends 'claude' | 'codex' | 'opencode'>(agent: T, model: z.ZodString) =>
  z.strictObject({ kind: z.literal(agent), model, auth: apiKeyAuthSchema });
const claudeAgentSchema = agentSchema('claude', text);
const codexAgentSchema = agentSchema('codex', text);
const opencodeAgentSchema = agentSchema('opencode', opencodeModel);
/** One schema for both the authored file and the stored definition; API keys only. */
export const evalAgentSchema = z.discriminatedUnion(
  'kind',
  [claudeAgentSchema, codexAgentSchema, opencodeAgentSchema],
  { error: 'Choose kind "claude", "codex" or "opencode".' },
);

export type EvalAgent = z.infer<typeof evalAgentSchema>;
/** Per config agent, the agent that reviews its trials; null when no review model is served. */
export const reviewAgentsSchema = z.array(evalAgentSchema.nullable());
