import { taskEnforcementSchema } from '@malm/eval-contracts';
import type { z } from 'zod';

import {
  kubernetesEnvironmentSchema,
  type nativeSecurityProfileSchema,
} from './schemas/harbor-evaluation-job.schema.ts';
import type { httpMcpForwarderSchema } from '../proxies/http-mcp-forwarder-route.schema.ts';
import type { JobConfigInput, TaskProfile } from './job-config-input.ts';

export type JobEnvironmentContext = {
  profile: TaskProfile | undefined;
  securityProfile: z.infer<typeof nativeSecurityProfileSchema>;
  mcpRoute: z.infer<typeof httpMcpForwarderSchema> | undefined;
  candidateEnvironment: Record<string, string>;
};

const stdioProbe = (candidate: JobConfigInput['candidate']) =>
  candidate.kind === 'mcp-stdio' ? { command: candidate.command, args: candidate.args } : undefined;

const kubernetesJobEnvironment = (
  input: JobConfigInput,
  kubernetes: NonNullable<JobConfigInput['kubernetes']>,
  candidateEnvironment: Record<string, string>,
) => {
  const probe = stdioProbe(input.candidate);
  return {
    import_path: 'malm_kubernetes:KubernetesEnvironment',
    delete: true,
    kwargs: {
      malm_kubernetes: kubernetesEnvironmentSchema.parse({
        ...kubernetes,
        resources: taskEnforcementSchema.parse(input.taskEnforcement).main,
        candidate_env: Object.keys(candidateEnvironment),
        ...(probe ? { stdio_probe: probe } : {}),
      }),
    },
  };
};

const dockerJobEnvironment = (input: JobConfigInput, context: JobEnvironmentContext) => {
  const { profile, securityProfile, mcpRoute } = context;
  const probe = stdioProbe(input.candidate);
  return {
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
      ...(probe ? { malm_stdio_probe: probe } : {}),
      ...(input.config.connection_check
        ? { malm_connection_check: input.config.connection_check }
        : {}),
    },
  };
};

/** Harbor's environment entry: the Malm Kubernetes environment, or Docker with its bounds. */
export const jobEnvironment = (input: JobConfigInput, context: JobEnvironmentContext) =>
  input.kubernetes
    ? kubernetesJobEnvironment(input, input.kubernetes, context.candidateEnvironment)
    : dockerJobEnvironment(input, context);
