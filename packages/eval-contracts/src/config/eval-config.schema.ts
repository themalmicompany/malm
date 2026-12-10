import { z } from 'zod';
import { text, evalSourceSchema } from './eval-source.schema.ts';
import {
  evalAgentSchema,
  envName,
  evalConnectionReferenceSchema,
  evalEnvValueSchema,
  evalInterfaceSchema,
  evalScenarioSchema,
} from './eval-requirements.ts';
import {
  mtestScenarioSchema,
  evalScenarioObservationReadConnectionSchema,
} from './eval-mtest.schema.ts';
import { evalConfigIssues } from './eval-config-issues.schema.ts';

export * from './eval-source.schema.ts';
export * from './eval-requirements.ts';
export * from './eval-mtest.schema.ts';
export * from './eval-config-issues.schema.ts';

export const evaluationCompanySchema = z
  .object({
    id: text.describe(
      'Stable company identity across its products and evaluations. Example: acme.',
    ),
    name: text.describe('Official company name, not an evaluation title. Example: Acme, Inc.'),
    logo_url: z
      .url()
      .optional()
      .describe('Optional public company logo URL. Never include credentials or private URLs.'),
    product: z
      .object({
        id: text.describe(
          'Stable identity of the real product across evaluations and interfaces. Reuse an existing product ID; do not substitute an evaluation ID or append a version/interface suffix. Example: acme.',
        ),
        name: text.describe(
          'Official product name only, not the evaluation title, interface or version. Example: Acme Search, not Acme seven research workflows or Acme CLI.',
        ),
      })
      .strict(),
  })
  .strict()
  .describe('The product and company being evaluated. Shown in result artifacts.');

export const evaluationNameDescription = 'Human-readable evaluation name.';
export const evaluationNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe(evaluationNameDescription);
export const evalEnvDescription =
  'Environment values for the evaluation. Use organization connection references for API keys; never store secret values here.';

/** Message shown when an authored file still carries a server-owned connection pin. */
export const authoringConnectionPinError =
  'Remove id and version from connection references in eval.json; Malm keeps them in .malm/eval.lock.json.';
/** Message shown when an authored file still carries the server-assigned id. */
export const authoringEvaluationIdError =
  'Remove evaluation_id from eval.json; Malm keeps it in .malm/eval.lock.json.';
/**
 * Authored connection reference: `id` and `version` are server-owned pins that
 * `malm eval setup` records in `.malm/eval.lock.json`, so an authored file must
 * not carry them. The stored and request schemas keep them.
 */
export const authoringConnectionReferenceSchema = z.strictObject({
  kind: evalConnectionReferenceSchema.shape.kind,
  name: evalConnectionReferenceSchema.shape.name,
  field: evalConnectionReferenceSchema.shape.field,
  id: z.never({ error: authoringConnectionPinError }).optional(),
  version: z.never({ error: authoringConnectionPinError }).optional(),
});
/** Authored environment entry: pins are forbidden on connection references. */
export const evalAuthoringEnvValueSchema = z.union(
  [
    z.strictObject({ kind: z.literal('env'), from_env: envName }),
    authoringConnectionReferenceSchema,
  ],
  {
    error: (issue) =>
      typeof issue.input === 'string'
        ? 'Replace the plain value with an environment reference: { "kind": "env", "from_env": "NAME" } for a host value, or a connection reference { "kind": "connection", "name": "connection-name", "field": "field" }.'
        : undefined,
  },
);

/** One entry per agent and model; shared by the stored and authoring schemas. */
export const evalAgentPairRefinement = (
  agents: readonly { kind: string; model: string }[],
  context: z.RefinementCtx,
) => {
  const seen = new Set<string>();
  agents.forEach((entry, index) => {
    const key = JSON.stringify([entry.kind, entry.model]);
    if (seen.has(key)) {
      context.addIssue({
        code: 'custom',
        path: [index],
        message: 'Duplicate agent/model pair. Keep one entry per kind and model.',
      });
    }
    seen.add(key);
  });
};

export const evalSettingsSchema = z
  .object({
    repetitions: z
      .number()
      .int()
      .positive()
      .default(1)
      .describe('Times each scenario runs for every agent. Each repetition is a separate trial.'),
    concurrency: z
      .number()
      .int()
      .positive()
      .default(1)
      .describe(
        'Maximum trials and automatic reviews that may run at the same time, counted together. The server may apply a lower limit.',
      ),
    network: z
      .enum(['public', 'sealed'])
      .optional()
      .describe(
        'Trial pods reach public internet addresses on ports 443 and 80 by default; private ranges stay blocked. Set "sealed" to allow only the model gateway, DNS and the eval MCP host.',
      ),
  })
  .strict()
  .describe(
    'Trial execution settings. repetitions and concurrency default to 1; network defaults to public internet.',
  );

const evalConfigBaseSchema = z
  .object({
    name: evaluationNameSchema,
    evaluation_id: text.describe(
      'Assigned by Malm at setup and recorded in .malm/eval.lock.json beside eval.json. Leave it out of eval.json.',
    ),
    company: evaluationCompanySchema,
    source: evalSourceSchema.optional(),
    interface: evalInterfaceSchema,
    connection_check: z
      .strictObject({
        command: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u),
        args: z.array(z.string().max(1024)).max(32).optional(),
      })
      .optional()
      .describe(
        'Explicit customer-authorized connection check in the prepared sandbox before paid model calls; may call external APIs. Never include secret values.',
      ),
    env: z.record(envName, evalEnvValueSchema).describe(evalEnvDescription).optional(),
    agents: z.array(evalAgentSchema).min(1).superRefine(evalAgentPairRefinement),
    settings: evalSettingsSchema.optional().default({ repetitions: 1, concurrency: 1 }),
    scenarios: z.array(evalScenarioSchema).min(1),
  })
  .strict();

export const evalConfigSchema = evalConfigBaseSchema.superRefine(evalConfigIssues);

/** Internal Malm MTEST evaluations add observations to the public configuration. */
export const mtestEvalConfigSchema = z
  .object({
    ...evalConfigBaseSchema.shape,
    scenarios: z.array(mtestScenarioSchema).min(1),
  })
  .strict()
  .superRefine(evalConfigIssues)
  .superRefine((config, context) => {
    const observedIssues = new Set<string>();
    config.scenarios.forEach((scenario, index) => {
      if (!scenario.observation) {
        return;
      }
      const observation = scenario.observation;
      const pairs = new Set<string>();
      observation.allocations.forEach((allocation, allocationIndex) => {
        const path = ['scenarios', index, 'observation', 'allocations', allocationIndex];
        if (allocation.agent_index >= config.agents.length) {
          context.addIssue({
            code: 'custom',
            path: [...path, 'agent_index'],
            message: 'Set observation.allocations[].agent_index below agents.length.',
          });
        }
        if (allocation.repetition > config.settings.repetitions) {
          context.addIssue({
            code: 'custom',
            path: [...path, 'repetition'],
            message: 'Set observation.allocations[].repetition to at most settings.repetitions.',
          });
        }
        const pair = String(allocation.agent_index) + ':' + String(allocation.repetition);
        if (pairs.has(pair)) {
          context.addIssue({
            code: 'custom',
            path: [...path, 'repetition'],
            message:
              'Duplicate MTEST allocation. Declare one allocation for each agent and repetition.',
          });
        }
        pairs.add(pair);
        if (observedIssues.has(allocation.issue_id)) {
          context.addIssue({
            code: 'custom',
            path: [...path, 'issue_id'],
            message: 'An MTEST issue can back only one observed trial.',
          });
        }
        observedIssues.add(allocation.issue_id);
      });
      config.agents.forEach((_agent, agentIndex) => {
        for (let repetition = 1; repetition <= config.settings.repetitions; repetition += 1) {
          if (!pairs.has(String(agentIndex) + ':' + String(repetition))) {
            context.addIssue({
              code: 'custom',
              path: ['scenarios', index, 'observation', 'allocations'],
              message:
                'Declare exactly one MTEST issue for every agent and repetition this scenario runs.',
            });
          }
        }
      });
    });
  });

export type EvalConfig = z.infer<typeof mtestEvalConfigSchema>;
/** A configuration before Malm assigns `evaluation_id`; carries connection pins when read back. */
export const evalConfigDraftSchema = z
  .object({
    ...evalConfigBaseSchema.shape,
    scenarios: z.array(mtestScenarioSchema).min(1),
  })
  .strict()
  .omit({ evaluation_id: true })
  .superRefine(evalConfigIssues);
export type EvalConfigDraft = z.infer<typeof evalConfigDraftSchema>;
/** Observer connection references. They stay out of `env` so no pod or profile gate sees them. */
export const observationConnectionReference = (config: {
  readonly scenarios: readonly object[];
}): z.infer<typeof evalScenarioObservationReadConnectionSchema>[] =>
  config.scenarios.flatMap((scenario) => {
    if (!('observation' in scenario)) {
      return [];
    }
    const observation = scenario.observation;
    if (
      typeof observation !== 'object' ||
      observation === null ||
      !('read_connection' in observation)
    ) {
      return [];
    }
    return [evalScenarioObservationReadConnectionSchema.parse(observation.read_connection)];
  });
