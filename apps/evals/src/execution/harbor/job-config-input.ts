import {
  taskEnforcementSchema,
  type EvalConfig,
  type PreparedEvalCandidate,
  type TrialRecord,
} from '@malm/eval-contracts';
import type { z } from 'zod';

import {
  nativeSecurityProfileSchema,
  type kubernetesEnvironmentSchema,
} from './schemas/harbor-evaluation-job.schema.ts';
import type { TrialModelCredential } from '../assigned/assignment.schema.ts';
import { readTrialSecurityProfile } from '../../runtime/container-security.ts';

export type JobConfigInput = {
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
};

export type TaskProfile = z.infer<typeof taskEnforcementSchema>;

const cloudKubernetesUnforwarded = (input: JobConfigInput) =>
  input.kubernetes !== undefined &&
  input.kubernetes.namespace !== 'malm-rehearsal' &&
  (!input.kubernetes.controller_managed ||
    !input.kubernetes.model_gateway ||
    !input.kubernetes.model_ca ||
    input.kubernetes.allow_fixture ||
    !input.modelCredentials?.length);

/** The bounded task profile, checked against the Kubernetes placement it must accompany. */
export const jobTaskProfile = (input: JobConfigInput): TaskProfile | undefined => {
  const profile = input.taskEnforcement
    ? taskEnforcementSchema.parse(input.taskEnforcement)
    : undefined;
  if (input.kubernetes && !profile) {
    throw new Error('Kubernetes evaluation requires its bounded task profile.');
  }
  if (cloudKubernetesUnforwarded(input)) {
    throw new Error(
      'Cloud Kubernetes execution requires controller-owned private TLS model forwarding.',
    );
  }
  return profile;
};

/** The trial security profile: explicit, AppArmor on Kubernetes, else read from the host. */
export const jobSecurityProfile = async (input: JobConfigInput, profile: TaskProfile | undefined) =>
  nativeSecurityProfileSchema.parse(
    input.securityProfile ??
      (input.kubernetes
        ? 'apparmor-v1'
        : profile
          ? await readTrialSecurityProfile()
          : 'internal-local-v1'),
  );

const concurrencyDiffers = (input: JobConfigInput, profile: TaskProfile | undefined) =>
  profile !== undefined &&
  (input.concurrency ?? input.config.settings.concurrency) !== profile.effective_concurrency;

const forwardingUnbounded = (input: JobConfigInput, profile: TaskProfile | undefined) =>
  input.mcpForwardingUrl !== undefined &&
  input.mcpForwardingUrl !== '' &&
  (!profile || input.candidate.kind !== 'mcp-http' || !input.candidate.auth);

/** Inputs that only a bounded task profile may carry. */
export const assertProfiledInputs = (input: JobConfigInput, profile: TaskProfile | undefined) => {
  if (input.securityProfile && !profile) {
    throw new Error('Explicit trial security requires the bounded resource profile.');
  }
  if (input.modelCredentials && !profile) {
    throw new Error('Hosted model forwarding requires a bounded task enforcement profile.');
  }
  if (concurrencyDiffers(input, profile)) {
    throw new Error('Runtime concurrency differs from its task enforcement profile.');
  }
  if (forwardingUnbounded(input, profile)) {
    throw new Error('OAuth forwarding requires an assigned bounded MCP trial.');
  }
};
