import { z } from 'zod';
import { mtestEvalConfigSchema } from '../../config/eval-config.schema.ts';
import { envName } from '../../config/eval-agent.schema.ts';
import { preparedEvalCandidateSchema } from '../../preparation/prepared-eval-candidate.schema.ts';
import { modelRouteForAgent } from '../model/route.ts';
import { runRecordSchema } from '../../execution/run-record.schema.ts';
import { trialRecordSchema } from '../../execution/trial-record.schema.ts';
import { taskEnforcementSchema } from '../task-admission/resources/profile.schema.ts';
import { kubernetesEnvironmentSchema } from './environment.schema.ts';

export const trialModelCredentialSchema = z
  .object({
    trial_id: trialRecordSchema.shape.trial_id,
    attempt: z.number().int().positive(),
    credential_env: envName,
    base_url: z.url().refine((value) => {
      if (!URL.canParse(value)) {
        return false;
      }
      const url = new URL(value);
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    }, 'Model forwarding requires an HTTP(S) URL without credentials, query or fragment.'),
  })
  .strict();
export type TrialModelCredential = z.infer<typeof trialModelCredentialSchema>;

export const assignedExecutionSchema = z
  .object({
    execution_id: runRecordSchema.shape.execution_id,
    directory: z.string().min(1),
    input_directory: z.string().min(1),
    mcp_forwarding_url: trialModelCredentialSchema.shape.base_url.optional(),
    config: mtestEvalConfigSchema,
    candidate: preparedEvalCandidateSchema,
    attempts: z.array(trialRecordSchema).min(1),
    model_credentials: z.array(trialModelCredentialSchema).min(1).optional(),
    task_enforcement: taskEnforcementSchema.optional(),
    kubernetes: kubernetesEnvironmentSchema,
    environment: z.record(z.string(), z.string()),
  })
  .strict()
  .superRefine((work, context) => {
    if (
      work.mcp_forwarding_url &&
      work.task_enforcement &&
      work.candidate.kind === 'mcp-http' &&
      work.candidate.auth
    ) {
      context.addIssue({
        code: 'custom',
        path: ['task_enforcement'],
        message: 'The bounded task profile does not support an additional MCP forwarder service.',
      });
    }
    if (!work.model_credentials) {
      return;
    }
    const names = new Set<string>();
    const values = new Set<string>();
    const pairs = new Set<string>();
    if (work.model_credentials.length !== work.attempts.length) {
      context.addIssue({
        code: 'custom',
        path: ['model_credentials'],
        message: 'Each selected trial attempt requires exactly one model credential binding.',
      });
    }
    for (const [index, binding] of work.model_credentials.entries()) {
      const trial = work.attempts.find(
        (trial) => trial.trial_id === binding.trial_id && trial.attempt === binding.attempt,
      );
      const agent = trial && work.config.agents[trial.coding_agent_index];
      if (agent) {
        try {
          modelRouteForAgent(agent);
        } catch {
          context.addIssue({
            code: 'custom',
            path: ['model_credentials', index],
            message: 'Unsupported model route.',
          });
        }
      }
      const value = Object.hasOwn(work.environment, binding.credential_env)
        ? work.environment[binding.credential_env]
        : undefined;
      const pair = `${binding.trial_id}:${String(binding.attempt)}`;
      if (
        !trial ||
        !agent ||
        !value?.trim() ||
        names.has(binding.credential_env) ||
        values.has(value) ||
        pairs.has(pair)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['model_credentials', index],
          message:
            'Model bindings require unique references and nonce values for the exact selected API-key trial attempts.',
        });
      }
      names.add(binding.credential_env);
      if (value) {
        values.add(value);
      }
      pairs.add(pair);
    }
  });
export type AssignedExecution = z.infer<typeof assignedExecutionSchema>;
export const assignedConcurrencySchema = z.number().int().min(1).max(8);
