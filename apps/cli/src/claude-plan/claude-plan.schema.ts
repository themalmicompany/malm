import { z } from 'zod';

/**
 * The `sk-ant-oat` prefix matches the setup tokens `claude setup-token` prints
 * today; it is not a documented Claude Code rule.
 */
export const claudeOauthTokenPattern = /^sk-ant-oat[\x21-\x7e]{70,4086}$/u;

export const claudePlanContainerTokenResultSchema = z.strictObject({
  profile: z.string(),
  state: z.literal('container_token_saved'),
});
