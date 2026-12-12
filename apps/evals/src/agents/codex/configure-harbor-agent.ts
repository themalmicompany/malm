import { evalAgentCredentialEnv, type EvalAgent } from '@malm/eval-contracts';
import { harborAgentConfigurationSchema } from '../../execution/harbor/schemas/harbor-evaluation-job.schema.ts';
import { codexInstallation, codexVersion } from './installation.ts';

export const configureCodexAgent = (
  agent: Extract<EvalAgent, { kind: 'codex' }>,
  index: number,
  /** The in-pod ChatGPT plan `auth.json`; set only when this Codex agent runs on the plan. */
  mountPath?: string,
) => {
  return {
    installation: codexInstallation,
    agent: harborAgentConfigurationSchema.parse({
      import_path: 'malm_agents:PreparedCodex',
      model_name: agent.model,
      resume_trajectory: true,
      env: mountPath ? {} : { OPENAI_API_KEY: `malm-agent-${String(index)}-placeholder` },
      kwargs: {
        version: codexVersion,
        ...(mountPath
          ? { mounted_auth_json_path: mountPath }
          : {
              direct_credential: {
                source: evalAgentCredentialEnv(agent),
                target: 'OPENAI_API_KEY',
              },
            }),
        mcp_env_vars: [],
      },
    }),
  };
};
