export * from './eval-requirements.schema.ts';
export * from './eval-env.schema.ts';
export * from './eval-interface.schema.ts';
import type { EvalAgent } from './eval-requirements.schema.ts';

export const evalAgentCredentialEnv = (agent: EvalAgent): string => agent.auth.key_env;
