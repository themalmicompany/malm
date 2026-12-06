import { CliError } from '../../../errors.ts';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  evaluationSchema,
  evaluationWriteSchema,
  evaluationUpdateSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { accountArguments, type loadAccount } from '../../account.ts';
import { requestApiJson, readApiJson, apiClientError } from '../../client.ts';
import type { setupOperationSchema } from './setup.schema.ts';
import { setupConflict } from './errors.ts';

export const jsonHash = (value: Parameters<typeof toJsonValue>[0]) =>
  canonicalJson(toJsonValue(value)).hash;
/** The command that reads the newer cloud definition before a conflicting retry. */
export const readDefinitionArgv = (
  account: Awaited<ReturnType<typeof loadAccount>>,
  evaluationId: string,
) => ['malm', ...accountArguments(account), 'eval', 'show', '--evaluation', evaluationId];
export const scopeFor = (account: Awaited<ReturnType<typeof loadAccount>>) => ({
  origin: account.origin,
  profile: account.profile,
  organization_id: account.identity.organization.id,
});
export const evaluationPath = (org: string, id?: string) =>
  `/v1/orgs/${org}/evaluations${id ? `/${id}` : ''}`;
export const readDefinition = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  id: string,
) => {
  const result = await readApiJson(
    account.origin,
    account.key,
    evaluationPath(account.identity.organization.id, id),
    evaluationSchema,
    2 * 1024 ** 2,
  );
  if (result.id !== id || result.org_id !== account.identity.organization.id) {
    throw apiClientError(
      'EVALUATION_SCOPE_INVALID',
      'The returned evaluation does not match this account.',
    );
  }
  return result;
};
export const definitionMatches = (
  operation: z.infer<typeof setupOperationSchema>,
  evaluation: z.infer<typeof evaluationSchema>,
) => {
  return (
    evaluation.name === operation.config.name &&
    jsonHash(evaluation.config) === jsonHash({ ...operation.config, evaluation_id: evaluation.id })
  );
};

export const syncDefinition = async (
  account: Awaited<ReturnType<typeof loadAccount>>,
  operation: z.infer<typeof setupOperationSchema>,
  resume: boolean,
  recoveryId?: string,
  firstCreate = false,
) => {
  if (operation.stage === 'inputs') {
    if (!operation.evaluation_id || !operation.expected_revision) {
      throw new Error('Saved definition is absent.');
    }
    const current = await readDefinition(account, operation.evaluation_id);
    if (
      current.revision !== operation.expected_revision ||
      !definitionMatches(operation, current)
    ) {
      throw setupConflict('The cloud definition changed. Resolve its revision before setup.', {
        evaluationId: operation.evaluation_id,
        firstCreate,
        ...(firstCreate ? {} : { nextArgv: readDefinitionArgv(account, operation.evaluation_id) }),
      });
    }
    return current;
  }
  if (resume && operation.evaluation_id === null) {
    if (!recoveryId) {
      throw new CliError({
        code: 'SETUP_CREATE_UNCERTAIN',
        message: 'The previous definition creation may have succeeded.',
        hint: 'Use malm eval list to locate it, then repeat setup --resume --evaluation <id>. This command will not create another definition.',
      });
    }
    const current = await readDefinition(account, recoveryId);
    if (!definitionMatches(operation, current)) {
      throw setupConflict(
        'The selected cloud definition differs from the saved creation request.',
        {
          evaluationId: recoveryId,
          firstCreate: true,
        },
      );
    }
    return current;
  }
  if (resume && operation.evaluation_id) {
    const current = await readDefinition(account, operation.evaluation_id);
    if (
      current.revision === (operation.expected_revision ?? 0) + 1 &&
      definitionMatches(operation, current)
    ) {
      return current;
    }
    if (current.revision !== operation.expected_revision) {
      throw setupConflict('The cloud revision changed during setup.', {
        evaluationId: operation.evaluation_id,
        firstCreate,
        ...(firstCreate ? {} : { nextArgv: readDefinitionArgv(account, operation.evaluation_id) }),
      });
    }
  }
  const body = operation.evaluation_id
    ? evaluationUpdateSchema.parse({
        config: { ...operation.config, evaluation_id: operation.evaluation_id },
        expected_revision: operation.expected_revision,
      })
    : evaluationWriteSchema.parse({ config: operation.config });
  const result = await requestApiJson(
    account.origin,
    account.key,
    evaluationPath(account.identity.organization.id, operation.evaluation_id ?? undefined),
    evaluationSchema,
    {
      method: operation.evaluation_id ? 'PUT' : 'POST',
      json: toJsonValue(
        operation.evaluation_id
          ? { config: body.config, expected_revision: operation.expected_revision }
          : { config: body.config },
      ),
      statuses: operation.evaluation_id ? [200] : [201],
      maxBytes: 2 * 1024 ** 2,
    },
  );
  if (
    result.org_id !== account.identity.organization.id ||
    (operation.evaluation_id && result.id !== operation.evaluation_id) ||
    !definitionMatches(operation, result)
  ) {
    throw apiClientError(
      'EVALUATION_SCOPE_INVALID',
      'The returned definition differs from the saved setup request.',
    );
  }
  return result;
};
