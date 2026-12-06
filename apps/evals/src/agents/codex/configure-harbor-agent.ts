import { evalAgentCredentialEnv, type EvalAgent } from '@malm/eval-contracts';
import { harborAgentConfigurationSchema } from '../../execution/harbor/schemas/harbor-evaluation-job.schema.ts';
import { codexInstallation, codexVersion } from './installation.ts';

export const configureCodexAgent = (
  agent: Extract<EvalAgent, { kind: 'codex' }>,
  index: number,
) => {
  return {
    installation: codexInstallation,
    agent: harborAgentConfigurationSchema.parse({
      import_path: 'malm_agents:PreparedCodex',
      model_name: agent.model,
      resume_trajectory: true,
      env: { OPENAI_API_KEY: `malm-agent-${String(index)}-placeholder` },
      kwargs: {
        version: codexVersion,
        direct_credential: {
          source: evalAgentCredentialEnv(agent),
          target: 'OPENAI_API_KEY',
        },
        mcp_env_vars: [],
      },
    }),
  };
};
