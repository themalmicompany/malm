import {
  evalAgentCredentialEnv,
  taskEnforcementSchema,
  type EvalConfig,
  type PreparedEvalCandidate,
  type TrialRecord,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isJsonObject } from '@malm/contracts';

import { evalMcpForwarderComposeSchema } from '../proxies/forwarder-compose.schema.ts';
import {
  harborEvaluationJobSchema,
  nativeSecurityProfileSchema,
  kubernetesEnvironmentSchema,
} from './schemas/harbor-evaluation-job.schema.ts';
import { configureEvaluationAgent } from '../../agents/configure-agent.ts';
import { httpMcpForwarderSchema } from '../proxies/http-mcp-forwarder-route.schema.ts';
import { requireCliRecorderRuntime } from '../../preparation/runtime/cli-recorder.ts';
import { configureEvaluationPlugin } from '../../agents/configure-plugin.ts';
import type { TrialModelCredential } from '../assigned/assignment.schema.ts';
import { readTrialSecurityProfile } from '../../runtime/container-security.ts';
/** The in-container credential paths a plan trial pod reads; the controller adds the mounts. */
const CLAUDE_PLAN_SECRET_TOKEN_PATH = '/run/malm-plan/claude/oauth-token';
const CHATGPT_PLAN_SECRET_AUTH_PATH = '/run/malm-plan/codex/auth.json';

/** Environment names that must never reach a Claude plan execution. */
const CLAUDE_PLAN_BLOCKED_ENV_NAMES = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);

/** Environment names that must never reach a ChatGPT plan execution. */
const CHATGPT_PLAN_BLOCKED_ENV_NAMES = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'CODEX_HOME',
]);

const planAgents = [
  {
    plan: 'claude-plan',
    kind: 'claude',
    mount: ['claude', CLAUDE_PLAN_SECRET_TOKEN_PATH],
    blocked: CLAUDE_PLAN_BLOCKED_ENV_NAMES,
    refusal:
      'Claude plan authentication requires an evaluation with at least one Claude Code agent.',
  },
  {
    plan: 'chatgpt-plan',
    kind: 'codex',
    mount: ['codex', CHATGPT_PLAN_SECRET_AUTH_PATH],
    blocked: CHATGPT_PLAN_BLOCKED_ENV_NAMES,
    refusal: 'ChatGPT plan authentication requires an evaluation with at least one Codex agent.',
  },
] as const;

/** The plan credential mounts an execution's agents read and the env names its plans block. */
const planMounts = (
  planAuth: { plans?: readonly string[] | undefined } | undefined,
  agents: readonly { kind: string }[],
) => {
  // Without `plans`, plan_auth means the Claude plan.
  const plans = planAuth ? (planAuth.plans ?? ['claude-plan']) : [];
  const used = planAgents.filter(({ plan }) => plans.includes(plan));
  for (const { kind, refusal } of used) {
    if (!agents.some((agent) => agent.kind === kind)) {
      throw new Error(refusal);
    }
  }
  return {
    mounts: Object.fromEntries(used.map(({ mount }) => mount)),
    blocked: new Set(used.flatMap(({ blocked }) => [...blocked])),
  };
};

export const writeJobConfig = async (input: {
  /** Working directory for launchers, task instructions and generated configuration. */
  directory: string;
  workspaceDirectory: string;
  attempts: TrialRecord[];
  concurrency?: number;
  modelCredentials?: TrialModelCredential[];
  mcpForwardingUrl?: string;
  taskEnforcement?: z.infer<typeof taskEnforcementSchema>;
  securityProfile?: z.infer<typeof nativeSecurityProfileSchema>;
  kubernetes?: z.infer<typeof kubernetesEnvironmentSchema>;
  agentIndexes?: number[];
  /** Harbor writes its job/trial evidence here directly, including while trials are active. */
  evidenceDirectory: string;
  executionId: string;
  config: EvalConfig;
  candidate: PreparedEvalCandidate;
  taskDirectories: string[];
  repetitions?: number;
}): Promise<void> => {
  const plans = planMounts(input.kubernetes?.plan_auth, input.config.agents);
  const profile = input.taskEnforcement
    ? taskEnforcementSchema.parse(input.taskEnforcement)
    : undefined;
  if (input.kubernetes && !profile) {
    throw new Error('Kubernetes evaluation requires its bounded task profile.');
  }
  if (
    input.kubernetes &&
    input.kubernetes.namespace !== 'malm-rehearsal' &&
    (!input.kubernetes.controller_managed ||
      !input.kubernetes.model_gateway ||
      !input.kubernetes.model_ca ||
      input.kubernetes.allow_fixture ||
      !input.modelCredentials?.length)
  ) {
    throw new Error(
      'Cloud Kubernetes execution requires controller-owned private TLS model forwarding.',
    );
  }
  const securityProfile = nativeSecurityProfileSchema.parse(
    input.securityProfile ??
      (input.kubernetes
        ? 'apparmor-v1'
        : profile
          ? await readTrialSecurityProfile()
          : 'internal-local-v1'),
  );
  if (input.securityProfile && !profile) {
    throw new Error('Explicit trial security requires the bounded resource profile.');
  }
  if (input.modelCredentials && !profile) {
    throw new Error('Hosted model forwarding requires a bounded task enforcement profile.');
  }
  if (
    profile &&
    (input.concurrency ?? input.config.settings.concurrency) !== profile.effective_concurrency
  ) {
    throw new Error('Runtime concurrency differs from its task enforcement profile.');
  }
  if (
    input.mcpForwardingUrl &&
    (!profile || input.candidate.kind !== 'mcp-http' || !input.candidate.auth)
  ) {
    throw new Error('OAuth forwarding requires an assigned bounded MCP trial.');
  }
  await requireCliRecorderRuntime(input.config, input.candidate);
  const agents = input.config.agents.map((agent, index) => {
    const configured = configureEvaluationAgent(agent, index, plans.mounts);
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
  const candidateImage = input.candidate.runtime.image_id;
  const mcpRoute =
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
  await mkdir(join(input.directory, 'tasks'), { recursive: true, mode: 0o700 });
  // Compose saves references only; the trial receives its selected credentials at startup.
  const credentialNames = new Set([
    ...input.config.agents.map(evalAgentCredentialEnv),
    ...(input.modelCredentials?.map((binding) => binding.credential_env) ?? []),
  ]);
  const candidateEnvironment = Object.fromEntries(
    Object.keys(input.config.env ?? {})
      .filter((name) => !credentialNames.has(name) && !plans.blocked.has(name))
      .map((name) => [name, `\${${name}:?}`]),
  );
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
  for (const task of input.taskDirectories) {
    if (input.kubernetes) {
      continue;
    }
    const compose = evalMcpForwarderComposeSchema.parse({
      services: {
        main: {
          image: candidateImage,
          labels: { 'com.malm.evaluation-run': input.executionId },
          ...(profile
            ? {
                cpus: profile.main.cpu_millis / 1000,
                mem_limit: profile.main.memory_mib * 1024 ** 2,
                memswap_limit: profile.main.memory_mib * 1024 ** 2,
                pids_limit: profile.main.pids,
                restart: 'no',
                user: '1000:1000',
                privileged: false,
                read_only: true,
                cap_drop: ['ALL'],
                // Harbor's trusted root uploads/chown need these; task processes have no effective caps.
                cap_add: ['CHOWN', 'DAC_OVERRIDE'],
                security_opt: [
                  'no-new-privileges:true',
                  ...(securityProfile === 'apparmor-v1' ? ['apparmor=malm-trial-v1'] : []),
                ],
                pid: '',
                ipc: 'private',
                cgroup: 'private',
                entrypoint: [],
                logging: { driver: 'json-file', options: { 'max-size': '1m', 'max-file': '2' } },
              }
            : {}),
          ...(Object.keys(candidateEnvironment).length
            ? { environment: candidateEnvironment }
            : {}),
        },
      },
    });
    await mkdir(join(task, 'environment'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(task, 'environment', 'docker-compose.yaml'),
      `${JSON.stringify(compose, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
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
    environment: input.kubernetes
      ? {
          import_path: 'malm_kubernetes:KubernetesEnvironment',
          delete: true,
          kwargs: {
            malm_kubernetes: kubernetesEnvironmentSchema.parse({
              ...input.kubernetes,
              resources: taskEnforcementSchema.parse(input.taskEnforcement).main,
              candidate_env: Object.keys(candidateEnvironment),
              ...(input.candidate.kind === 'mcp-stdio'
                ? {
                    stdio_probe: {
                      command: input.candidate.command,
                      args: input.candidate.args,
                    },
                  }
                : {}),
            }),
          },
        }
      : {
          type: 'docker',
          delete: true,
          kwargs: {
            ...(profile
              ? { malm_task_enforcement: profile, malm_security_profile: securityProfile }
              : {}),
            ...(input.candidate.kind === 'mcp-http'
              ? { malm_http_probe: mcpRoute ? 'http://127.0.0.1:8788/mcp' : input.candidate.url }
              : {}),
            ...(mcpRoute ? { malm_mcp_route: mcpRoute } : {}),
            ...(input.candidate.kind === 'mcp-stdio'
              ? {
                  malm_stdio_probe: {
                    command: input.candidate.command,
                    args: input.candidate.args,
                  },
                }
              : {}),
            ...(input.config.connection_check
              ? { malm_connection_check: input.config.connection_check }
              : {}),
          },
        },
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
        trials: input.attempts.map((trial) => {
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
        }),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
};
