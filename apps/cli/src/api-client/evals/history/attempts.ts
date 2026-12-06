import { trialAttemptHistorySchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount } from '../../account.ts';
import { apiClientError, readApiJson } from '../../client.ts';

import { executionReadError } from '../execution/access.ts';
import { attemptOptionsSchema } from './options.schema.ts';

export const listTrialAttempts = async (
  options: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof attemptOptionsSchema>,
) => {
  const parsed = attemptOptionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'ATTEMPT_OPTIONS_INVALID',
      'Select valid evaluation, execution and trial IDs, a limit from 1 to 100 and a nonnegative integer cursor.',
    );
  }
  const query = parsed.data,
    account = await loadAccount(options),
    org = account.identity.organization.id;
  const parameters = new URLSearchParams({
    limit: String(query.limit),
    cursor: String(query.cursor),
  });
  try {
    const page = await readApiJson(
      account.origin,
      account.key,
      `/v1/orgs/${org}/executions/${query.execution}/trials/${encodeURIComponent(query.trial)}/attempts?${parameters.toString()}`,
      trialAttemptHistorySchema,
    );
    let previous = query.cursor;
    if (
      page.org_id !== org ||
      page.evaluation_id !== query.evaluation ||
      page.execution_id !== query.execution ||
      page.trial_id !== query.trial ||
      page.items.length > query.limit ||
      page.items.some((item) => {
        const invalid = item.attempt <= previous;
        previous = item.attempt;
        return invalid;
      }) ||
      (page.next_cursor !== null &&
        (page.items.length !== query.limit || page.next_cursor !== page.items.at(-1)?.attempt))
    ) {
      throw apiClientError(
        'ATTEMPT_PAGE_INVALID',
        'The attempt page differs from the requested scope or order.',
      );
    }
    return page;
  } catch (error) {
    throw executionReadError(error instanceof Error ? error : new Error());
  }
};
