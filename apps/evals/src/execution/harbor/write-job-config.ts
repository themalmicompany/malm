import { evalAgentCredentialEnv } from '@malm/eval-contracts';
import type { z } from 'zod';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isJsonObject } from '@malm/contracts';

import { harborEvaluationJobSchema } from './schemas/harbor-evaluation-job.schema.ts';
import { configureEvaluationAgent } from '../../agents/configure-agent.ts';
import { httpMcpForwarderSchema } from '../proxies/http-mcp-forwarder-route.schema.ts';
import { requireCliRecorderRuntime } from '../../preparation/runtime/cli-recorder.ts';
import { configureEvaluationPlugin } from '../../agents/configure-plugin.ts';
import { planMounts } from './plan-mounts.ts';
import {
  assertProfiledInputs,
  jobSecurityProfile,
  jobTaskProfile,
  type JobConfigInput,
} from './job-config-input.ts';
import { writeTaskCompose } from './job-compose.ts';
import { jobEnvironment } from './job-environment.ts';

type McpRoute = z.infer<typeof httpMcpForwarderSchema>;

const configureJobAgents = (input: JobConfigInput, mounts: Record<string, string>) =>
  input.config.agents.map((agent, index) => {
    const configured = configureEvaluationAgent(agent, index, mounts);
    if (input.candidate.kind === 'plugin') {
      configured.agent.kwargs['plugin'] = configureEvaluationPlugin(agent, input.candidate);
      if (agent.kind === 'opencode') {
        const existing = configured.agent.kwargs['opencode_config'];
        configured.agent.kwargs['opencode_config'] = {
          ...(isJsonObject(existing) ? existing : {}),
          plugin: [
            `file://${input.candidate.root}${input.candidate.entry ? `/${input.candidate.entry.replace(/^\.\//u, '')}` : ''}`,
          ],
        };
      }
    }
    return configured;
  });

const candidateMcpRoute = (input: JobConfigInput): McpRoute | undefined =>
  input.candidate.kind === 'mcp-http' && input.candidate.auth
    ? httpMcpForwarderSchema.parse(
        input.mcpForwardingUrl
          ? {
              url: input.mcpForwardingUrl,
              header: 'authorization',
              prefix: 'Bearer ',
              key_env: input.candidate.auth.key_env,
            }
          : { url: input.candidate.url, ...input.candidate.auth },
      )
    : undefined;

// Compose saves references only; the trial receives its selected credentials at startup.
const candidateEnvironmentReferences = (input: JobConfigInput, blocked: Set<string>) => {
  const credentialNames = new Set([
    ...input.config.agents.map(evalAgentCredentialEnv),
    ...(input.modelCredentials?.map((binding) => binding.credential_env) ?? []),
  ]);
  return Object.fromEntries(
    Object.keys(input.config.env ?? {})
      .filter((name) => !credentialNames.has(name) && !blocked.has(name))
      .map((name) => [name, `\${${name}:?}`]),
  );
};

const addAgentMcpSettings = (
  input: JobConfigInput,
  agents: ReturnType<typeof configureJobAgents>,
  context: { mcpRoute: McpRoute | undefined; candidateEnvironment: Record<string, string> },
) => {
  const { mcpRoute, candidateEnvironment } = context;
  for (const { agent } of agents) {
    if (input.kubernetes && !input.mcpForwardingUrl && mcpRoute) {
      // Names only: the value reaches the agent through candidate_env.
      agent.kwargs['mcp_http_auth'] = {
        header: mcpRoute.header,
        key_env: mcpRoute.key_env,
        prefix: mcpRoute.prefix ?? '',
      };
    }
    if (agent.import_path === 'malm_agents:PreparedCodex') {
      agent.kwargs['mcp_env_vars'] = Object.keys(candidateEnvironment);
    }
  }
};

const assignmentTrial = (input: JobConfigInput, trial: JobConfigInput['attempts'][number]) => {
  const binding = input.modelCredentials?.find(
    (binding) => binding.trial_id === trial.trial_id && binding.attempt === trial.attempt,
  );
  if (input.modelCredentials && !binding) {
    throw new Error('Selected trial has no per-trial model credential binding.');
  }
  return {
    trial_id: trial.trial_id,
    attempt: trial.attempt,
    scenario_id: trial.scenario_id,
    coding_agent_index: input.agentIndexes
      ? input.agentIndexes.indexOf(trial.coding_agent_index)
      : trial.coding_agent_index,
    repetition: trial.repetition,
    ...(binding
      ? {
          // The Python launcher reads this binding as `credential_env`;
          // eval.json's interface key (`key_env`) is a different field.
          model_credential: {
            credential_env: binding.credential_env,
            base_url: binding.base_url,
          },
        }
      : {}),
  };
};

export const writeJobConfig = async (input: JobConfigInput): Promise<void> => {
  const plans = planMounts(input.kubernetes?.plan_auth, input.config.agents);
  const profile = jobTaskProfile(input);
  const securityProfile = await jobSecurityProfile(input, profile);
  assertProfiledInputs(input, profile);
  await requireCliRecorderRuntime(input.config, input.candidate);
  const agents = configureJobAgents(input, plans.mounts);
  const mcpRoute = candidateMcpRoute(input);
  await mkdir(join(input.directory, 'tasks'), { recursive: true, mode: 0o700 });
  const candidateEnvironment = candidateEnvironmentReferences(input, plans.blocked);
  addAgentMcpSettings(input, agents, { mcpRoute, candidateEnvironment });
  for (const task of input.kubernetes ? [] : input.taskDirectories) {
    await writeTaskCompose({
      directory: task,
      image: input.candidate.runtime.image_id,
      executionId: input.executionId,
      profile,
      securityProfile,
      environment: candidateEnvironment,
    });
  }
  const job = harborEvaluationJobSchema.parse({
    job_name: 'malm-evaluation',
    jobs_dir: input.evidenceDirectory,
    n_attempts: input.kubernetes
      ? input.attempts.length
      : (input.repetitions ?? input.config.settings.repetitions),
    n_concurrent_trials: input.concurrency ?? input.config.settings.concurrency,
    quiet: true,
    retry: { max_retries: 0 },
    environment: jobEnvironment(input, {
      profile,
      securityProfile,
      mcpRoute,
      candidateEnvironment,
    }),
    verifier: { disable: true },
    agents: agents.map(({ agent }) => agent),
    tasks: input.taskDirectories.map((path) => ({ path })),
  });
  const configPath = join(input.directory, 'harbor-job.json');
  await writeFile(configPath, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
  await writeFile(
    join(input.directory, 'malm-assignment.json'),
    `${JSON.stringify(
      {
        workspace_directory: input.workspaceDirectory,
        trials: input.attempts.map((trial) => assignmentTrial(input, trial)),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
};
