import { CliError } from '../../errors.ts';
import type { z } from 'zod';
import { evaluationListQuerySchema, evaluationListSchema } from '@malm/eval-contracts';
import type { accountOptionsSchema } from '../account.schema.ts';
import { loadAccount } from '../account.ts';
import { readApiJson, apiClientError } from '../client.ts';

export const listEvaluations = async (
  options: z.infer<typeof accountOptionsSchema>,
  query: z.input<typeof evaluationListQuerySchema>,
) => {
  const parsed = evaluationListQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw apiClientError('LIST_OPTIONS_INVALID', 'Use a limit from 1 to 100 and a valid cursor.');
  }
  const { origin, key, identity } = await loadAccount(options);
  const parameters = new URLSearchParams({ limit: String(parsed.data.limit) });
  if (parsed.data.cursor) {
    parameters.set('cursor', parsed.data.cursor);
  }
  try {
    const page = await readApiJson(
      origin,
      key,
      `/v1/orgs/${identity.organization.id}/evaluations?${parameters.toString()}`,
      evaluationListSchema,
      1024 ** 2,
    );
    if (page.items.some((evaluation) => evaluation.org_id !== identity.organization.id)) {
      throw new Error('Evaluation page organization differs.');
    }
    return page;
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw apiClientError(
      'EVALUATIONS_UNAVAILABLE',
      'Could not read a valid evaluation page securely. Use a smaller --limit if the page is too large.',
    );
  }
};
