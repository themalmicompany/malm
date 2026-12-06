import { evalAgentCredentialEnv, type EvalAgent } from '@malm/eval-contracts';
import { harborAgentConfigurationSchema } from '../../execution/harbor/schemas/harbor-evaluation-job.schema.ts';
import { opencodeInstallation, opencodeVersion } from './installation.ts';

export const configureOpenCodeAgent = (
  agent: Extract<EvalAgent, { kind: 'opencode' }>,
  index: number,
) => {
  const provider = agent.model.slice(0, agent.model.indexOf('/'));
  if (provider !== 'openai' && provider !== 'anthropic' && provider !== 'deepseek') {
    throw new Error(
      `OpenCode provider “${provider}” is not supported. Use openai/model, anthropic/model or deepseek/model.`,
    );
  }
  const target = {
    openai: 'OPENAI_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY',
    deepseek: 'DEEPSEEK_API_KEY',
  }[provider];
  return {
    installation: opencodeInstallation,
    agent: harborAgentConfigurationSchema.parse({
      import_path: 'malm_agents:PreinstalledOpenCode',
      model_name: agent.model,
      resume_trajectory: true,
      env: { [target]: `malm-agent-${String(index)}-placeholder` },
      kwargs: {
        version: opencodeVersion,
        direct_credential: { source: evalAgentCredentialEnv(agent), target: target },
        opencode_config: { enabled_providers: [provider] },
      },
    }),
  };
};
