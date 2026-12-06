import { CliError } from '../../../errors.ts';
import { parseJson, resourceIdSchema } from '@malm/contracts';

import {
  executionSchema,
  executionListSchema,
  executionListQuerySchema,
  executionCursorSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { loadAccount } from '../../account.ts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import {
  ApiHttpError,
  apiClientError,
  requestApiJson,
  unsupportedCliVersion,
} from '../../client.ts';

import { executionIdsSchema } from './execution.schema.ts';

export const scopedExecution = (
  execution: z.infer<typeof executionSchema>,
  org: string,
  evaluation: string,
  id?: string,
) => {
  if (
    execution.org_id !== org ||
    execution.evaluation_id !== evaluation ||
    (id && execution.id !== id)
  ) {
    throw apiClientError(
      'EXECUTION_SCOPE_INVALID',
      'The execution response differs from the selected organization or execution.',
    );
  }
  return execution;
};
export const readExecution = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  ids: z.infer<typeof executionIdsSchema>,
  signal?: AbortSignal,
  options: { captureWait?: boolean; captureStatus?: boolean } = {},
) => {
  const headers = {
    ...(options.captureWait ? { 'Malm-Execution-Wait': '1' } : {}),
    ...(options.captureStatus ? { 'Malm-Execution-Status': '1' } : {}),
  };
  return scopedExecution(
    await requestApiJson(
      account.origin,
      account.key,
      `/v1/orgs/${account.identity.organization.id}/executions/${ids.execution}`,
      executionSchema,
      {
        maxBytes: 2 * 1024 ** 2,
        timeoutMs: null,
        ...(signal ? { signal } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
      },
    ),
    account.identity.organization.id,
    ids.evaluation,
    ids.execution,
  );
};

const normalize = (error: Error, action: 'read' | 'cancel'): CliError => {
  if (unsupportedCliVersion(error)) {
    return error;
  }
  if (error instanceof CliError && action === 'read') {
    return error;
  }
  const status = error instanceof ApiHttpError ? error.status : undefined;
  const uncertain =
    action === 'cancel' &&
    (status === undefined || status < 400 || status >= 500 || status === 408);
  return new CliError({
    code: uncertain ? 'CANCELLATION_UNCERTAIN' : 'EXECUTION_UNAVAILABLE',
    message: uncertain
      ? 'The API may have recorded cancellation. Process stop is unverified.'
      : `Could not ${action} the selected execution securely.`,
    hint: uncertain
      ? 'Read status with malm execution watch --once. Repeat cancellation only explicitly; do not create a replacement execution.'
      : 'Check the selected account and execution IDs, then retry the read or explicit cancellation.',
    retryable: action === 'read' && (status === undefined || status === 429 || status >= 500),
    ...(status === undefined
      ? {}
      : {
          details: {
            status,
            ...(error instanceof ApiHttpError
              ? {
                  api_error: {
                    code: error.code,
                    message: error.message,
                    hint: error.hint,
                    ...error.details,
                  },
                }
              : {}),
          },
        }),
  });
};

export const executionHistory = async (
  options: z.infer<typeof accountOptionsSchema>,
  evaluationId: string,
  rawQuery: z.input<typeof executionListQuerySchema> = {},
) => {
  const parsed = resourceIdSchema.safeParse(evaluationId);
  const query = executionListQuerySchema.safeParse(rawQuery);
  if (!parsed.success || !query.success) {
    throw apiClientError(
      'EXECUTION_OPTIONS_INVALID',
      'Select a valid evaluation ID, limit from 1 to 100 and execution cursor.',
    );
  }
  const account = await loadAccount(options);
  try {
    const parameters = new URLSearchParams({ limit: String(query.data.limit) });
    if (query.data.cursor) {
      parameters.set('cursor', query.data.cursor);
    }
    parameters.set('evaluation_id', parsed.data);
    const page = await requestApiJson(
      account.origin,
      account.key,
      `/v1/orgs/${account.identity.organization.id}/executions?${parameters.toString()}`,
      executionListSchema,
      { maxBytes: 1024 ** 2 },
    );
    const decode = (cursor: string) =>
      executionCursorSchema.parse(parseJson(Buffer.from(cursor, 'base64url').toString('utf8')));
    let previous = query.data.cursor ? decode(query.data.cursor) : null;
    const seen = new Set<string>();
    if (page.items.length > query.data.limit) {
      throw new Error('Execution page exceeds its requested limit.');
    }
    for (const execution of page.items) {
      if (
        execution.org_id !== account.identity.organization.id ||
        execution.evaluation_id !== parsed.data
      ) {
        throw apiClientError(
          'EXECUTION_SCOPE_INVALID',
          'The execution page differs from the selected organization or evaluation.',
        );
      }
      if (
        seen.has(execution.id) ||
        (previous &&
          !(
            execution.created_at < previous.created_at ||
            (execution.created_at === previous.created_at && execution.id < previous.id)
          ))
      ) {
        throw new Error('Execution page order does not advance.');
      }
      seen.add(execution.id);
      previous = { created_at: execution.created_at, id: execution.id };
    }
    if (page.next_cursor) {
      const next = decode(page.next_cursor);
      if (
        page.items.length !== query.data.limit ||
        !previous ||
        next.created_at !== previous.created_at ||
        next.id !== previous.id
      ) {
        throw new Error('Execution page cursor differs from its final item.');
      }
    }
    return { evaluation_id: parsed.data, ...page, limit: query.data.limit };
  } catch (error) {
    throw normalize(error instanceof Error ? error : new Error(), 'read');
  }
};

export const cancelExecution = async (
  options: z.infer<typeof accountOptionsSchema>,
  raw: z.input<typeof executionIdsSchema>,
) => {
  const parsed = executionIdsSchema.safeParse(raw);
  if (!parsed.success) {
    throw apiClientError(
      'EXECUTION_OPTIONS_INVALID',
      'Select valid --evaluation and --execution IDs.',
    );
  }
  const account = await loadAccount(options),
    ids = parsed.data;
  try {
    const execution = scopedExecution(
      await requestApiJson(
        account.origin,
        account.key,
        `/v1/orgs/${account.identity.organization.id}/executions/${ids.execution}/cancel`,
        executionSchema,
        { method: 'POST', maxBytes: 2 * 1024 ** 2 },
      ),
      account.identity.organization.id,
      ids.evaluation,
      ids.execution,
    );
    return {
      execution,
      cancellation_recorded: execution.cancel_requested_at !== null,
      process_stop: 'unverified',
    };
  } catch (error) {
    throw normalize(error instanceof Error ? error : new Error(), 'cancel');
  }
};

export const executionReadError = (error: Error) => normalize(error, 'read');

export const executionSummary = (execution: z.infer<typeof executionSchema>) => ({
  evaluation_id: execution.evaluation_id,
  execution_id: execution.id,
  request_id: execution.work_request.request_id,
  action: execution.work_request.action,
  status: execution.status,
  selected_trials: execution.selection_manifest?.count ?? execution.selected_trials.length,
  cancel_requested_at: execution.cancel_requested_at,
  observation: execution.observation ?? null,
  ...(execution.progress ? { progress: execution.progress } : {}),
  ...(execution.kubernetes_status ? { kubernetes_status: execution.kubernetes_status } : {}),
});
