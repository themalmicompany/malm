import { evalAgentCredentialEnv, type EvalAgent } from '@malm/eval-contracts';
import { harborAgentConfigurationSchema } from '../../execution/harbor/schemas/harbor-evaluation-job.schema.ts';
import { claudeInstallation, claudeVersion } from './installation.ts';

export const configureClaudeAgent = (
  agent: Extract<EvalAgent, { kind: 'claude' }>,
  index: number,
  mountPath?: string,
) => {
  const target = 'ANTHROPIC_API_KEY';
  return {
    installation: claudeInstallation,
    agent: harborAgentConfigurationSchema.parse({
      import_path: 'malm_agents:DirectClaudeCode',
      model_name: agent.model.replace(/^anthropic\//u, ''),
      resume_trajectory: true,
      env: mountPath ? {} : { [target]: `malm-agent-${String(index)}-placeholder` },
      kwargs: {
        version: claudeVersion,
        ...(mountPath
          ? { mounted_oauth_token_path: mountPath }
          : {
              direct_credential: {
                source: evalAgentCredentialEnv(agent),
                target,
              },
            }),
      },
    }),
  };
};
