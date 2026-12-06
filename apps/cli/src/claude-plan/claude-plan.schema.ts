import { z } from 'zod';

/** The only fields Malm reads from `claude auth status --json`; email and org stay unread. */
export const claudeAuthStatusSchema = z.looseObject({
  loggedIn: z.boolean(),
  authMethod: z.string(),
  subscriptionType: z.string().nullable().optional(),
});
export type ClaudeAuthStatus = z.infer<typeof claudeAuthStatusSchema>;

export const claudePlanStateSchema = z.enum(['connected', 'not_connected', 'wrong_auth_method']);

/**
 * The `sk-ant-oat` prefix matches the setup tokens `claude setup-token` prints
 * today; it is not a documented Claude Code rule.
 */
export const claudeOauthTokenPattern = /^sk-ant-oat[\x21-\x7e]{70,4086}$/u;

export const claudePlanContainerTokenResultSchema = z.strictObject({
  profile: z.string(),
  state: z.literal('container_token_saved'),
});

export const claudePlanNextActionSchema = z.strictObject({
  argv: z.array(z.string()).min(1),
  cwd: z.string(),
});

export const claudePlanStatusResultSchema = z.strictObject({
  profile: z.string(),
  state: claudePlanStateSchema,
  auth_method: z.string().nullable(),
  subscription_type: z.string().nullable(),
  claude_version: z.string().nullable(),
  container_token_present: z.boolean(),
  next_action: claudePlanNextActionSchema.nullable(),
});

export const claudePlanLogoutSchema = z.enum([
  'completed',
  'failed',
  'unavailable',
  'not_required',
]);
export type ClaudePlanLogout = z.infer<typeof claudePlanLogoutSchema>;

export const claudePlanDisconnectResultSchema = z.strictObject({
  profile: z.string(),
  state: z.literal('not_connected'),
  logout: claudePlanLogoutSchema,
  directory_removed: z.boolean(),
});
