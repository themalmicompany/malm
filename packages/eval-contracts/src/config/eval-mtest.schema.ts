import { z } from 'zod';
import { connectionFieldSchema, connectionNameSchema, resourceIdSchema } from '@malm/contracts';
import { text } from './eval-source.schema.ts';
import {
  evalRequirementSchema,
  evalScenarioFields,
  validateRequirementReferences,
  validateScenarioCoverage,
} from './eval-requirements.schema.ts';

/**
 * Internal to Malm MTEST evaluations. These schemas are composed into the stored and
 * runtime configuration but omitted from the published authoring schema.
 */

/** The pinned static organization connection the controller decrypts for its Linear reads. */
export const evalScenarioObservationReadConnectionSchema = z
  .strictObject({
    kind: z.literal('connection'),
    name: connectionNameSchema,
    field: connectionFieldSchema,
    id: resourceIdSchema
      .optional()
      .describe('Connection ID pinned by setup. Set together with revision.'),
    revision: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Connection revision pinned by setup. Set together with id.'),
  })
  .refine(
    (value) => Boolean(value.id) === Boolean(value.revision),
    'Connection ID and revision must be pinned together.',
  )
  .describe(
    'Pinned static Connection holding the read-only Linear API token. `malm eval setup` synchronizes it like an environment reference; credential files are not supported.',
  );

export const linearObservationRequirementSchema = z
  .strictObject({
    id: text,
    description: text.optional(),
    kind: z.literal('linear-observation'),
  })
  .describe('Grades a trial from the controller sealed before/after reads.');

export const mtestRequirementSchema = z.union([
  evalRequirementSchema,
  linearObservationRequirementSchema,
]);

export const mtestRequirementsSchema = z
  .array(mtestRequirementSchema)
  .superRefine((requirements, context) => {
    validateRequirementReferences(requirements, context);
    if (
      requirements.filter((requirement) => requirement.kind === 'linear-observation').length > 1
    ) {
      context.addIssue({
        code: 'custom',
        path: [],
        message: 'A scenario may declare at most one linear-observation requirement.',
      });
    }
  });

/**
 * A controller-sealed fixture for an update trial with one pinned MTEST issue per
 * agent/repetition pair, observed before launch and after the whole-pod stop. Allocations
 * are frozen per execution, so two concurrent executions can observe the same issue.
 */
export const evalScenarioObservationSchema = z
  .object({
    kind: z.literal('linear_mtest_update'),
    read_connection: evalScenarioObservationReadConnectionSchema,
    allocations: z
      .array(
        z
          .object({
            agent_index: z.number().int().nonnegative(),
            repetition: z.number().int().positive(),
            issue_id: z.uuid(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

/** Internal MTEST scenario: the authored scenario plus its observation block. */
export const mtestScenarioSchema = z
  .object({
    ...evalScenarioFields,
    requirements: mtestRequirementsSchema.optional(),
    observation: evalScenarioObservationSchema.optional(),
  })
  .strict()
  .superRefine((scenario, context) => {
    validateScenarioCoverage(scenario, context);
    const observations =
      scenario.requirements?.filter((requirement) => requirement.kind === 'linear-observation') ??
      [];
    if (observations.length > 0 && !scenario.observation) {
      context.addIssue({
        code: 'custom',
        path: ['requirements'],
        message:
          'A linear-observation requirement needs the scenario observation block; it grades that frozen allocation.',
      });
    }
  });

export type MtestScenario = z.infer<typeof mtestScenarioSchema>;
/** The requirement union stored and graded at runtime, including internal MTEST kinds. */
export type EvalRequirement = z.infer<typeof mtestRequirementSchema>;
/** The scenario union stored and graded at runtime, including internal MTEST observations. */
export type EvalScenario = z.infer<typeof mtestScenarioSchema>;
export type { EvalAuthoringInterface as EvalInterface } from './eval-requirements.schema.ts';
