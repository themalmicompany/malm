import type { receiptSchema } from './secrets.schema.ts';
import { randomUUID } from 'node:crypto';
import { CliError } from '../../errors.ts';
import {
  secretMetadataSchema,
  secretListSchema,
  secretNameSchema,
  secretScopeSchema,
  type secretAuthSchema,
  toJsonValue,
  type SecretUse,
} from '@malm/contracts';
import type { z } from 'zod';
import type { loadAccount } from '../account.ts';
import { accountArguments } from '../account.ts';
import { requestApiJson, ApiHttpError } from '../client.ts';
import { jsonHash } from '../evals/setup/definition.ts';
import { writeLocalJson } from '../files/local.ts';
import { readSecretValue } from './values.ts';
import {
  assertReceiptAccount,
  pendingReceipt,
  readReceipt,
  settleReceipt,
  type SecretMetadata,
  type SaveAction,
} from './receipt.ts';

export type SecretAccount = Awaited<ReturnType<typeof loadAccount>>;
export type SecretAuth = z.infer<typeof secretAuthSchema>;
type Receipt = z.infer<typeof receiptSchema>;
/** One add, replace or delete of a named secret and where its value comes from. */
type SaveSecretRequest = {
  name: string;
  action: SaveAction;
  human: boolean;
  /** Required by `add`; `replace` and `delete` keep the stored use. */
  use?: SecretUse;
  destinations?: string[];
  auth?: SecretAuth;
  secretStdin?: boolean;
  fromEnv?: string;
};
type Operation = {
  name: string;
  use: SecretUse | undefined;
  action: SaveAction;
  auth: SecretAuth;
  scope: z.infer<typeof secretScopeSchema>;
};

export const secretPath = (account: SecretAccount, suffix = '') =>
  `/v1/orgs/${account.identity.organization.id}/secrets${suffix}`;
export const listSecrets = (account: SecretAccount) =>
  requestApiJson(account.origin, account.key, secretPath(account), secretListSchema);
export const selectSecret = async (account: SecretAccount, name: string) =>
  (await listSecrets(account)).items.find((item) => item.name === name);
const accountBinding = (account: SecretAccount) => ({
  origin: account.origin,
  profile: account.profile,
  org_id: account.identity.organization.id,
});
const receiptDraft = (
  bound: ReturnType<typeof accountBinding>,
  operation: Operation,
  current: SecretMetadata | undefined,
) => ({
  ...bound,
  ...operation.scope,
  auth: operation.auth,
  name: operation.name,
  id: current?.id ?? randomUUID(),
  action: operation.action,
  expected_revision: current?.revision ?? 0,
});
/** One comparison for a secret's credential scheme and approved destinations. */
const sameScope = (
  left: { auth: SecretAuth; destinations: string[] },
  right: { auth: SecretAuth; destinations: string[] },
) =>
  jsonHash(left.auth) === jsonHash(right.auth) &&
  jsonHash(left.destinations) === jsonHash(right.destinations);
const staticAuth: SecretAuth = { type: 'static' };
const resolveAuth = (request: SaveSecretRequest, current: SecretMetadata | undefined) => {
  if (request.action !== 'add' && !current) {
    throw new CliError({
      code: 'SECRET_NOT_FOUND',
      message: 'No secret has this name in the selected organization.',
      hint: 'Run secrets list with the intended profile, API origin and organization.',
    });
  }
  const auth = request.action === 'add' ? (request.auth ?? staticAuth) : current?.auth;
  if (!auth) {
    throw new CliError({
      code: 'SECRET_NOT_FOUND',
      message: 'Select an existing secret.',
      hint: 'Run secrets list with the intended profile, API origin and organization.',
    });
  }
  return auth;
};
const resolveScope = (
  request: SaveSecretRequest,
  current: SecretMetadata | undefined,
  auth: SecretAuth,
) => {
  const scope = secretScopeSchema.parse({
    destinations: request.action === 'add' ? request.destinations : current?.destinations,
  });
  if (
    request.action === 'add' &&
    current &&
    (current.use !== request.use || !sameScope(current, { auth, destinations: scope.destinations }))
  ) {
    throw new CliError({
      code: 'SECRET_SCOPE_MISMATCH',
      message:
        'The name belongs to a different use, credential kind or destinations; no secret was sent.',
      hint: 'Select the correct secret or create another name with the intended use, kind and destinations.',
    });
  }
  return scope;
};
/** A static secret's value, or an OAuth client secret when the client authenticates. */
const readValue = (request: SaveSecretRequest, auth: SecretAuth) =>
  readSecretValue(
    request.action !== 'delete' && (auth.type === 'static' || auth.client_auth !== 'none'),
    { stdin: request.secretStdin === true, human: request.human, fromEnv: request.fromEnv },
  );
const requestMethods = { add: 'POST', replace: 'PUT', delete: 'DELETE' } as const;
const operationRequest = (operation: Operation, pending: Receipt, value: string | undefined) => ({
  method: requestMethods[operation.action],
  statuses: operation.action === 'add' ? [201] : [200],
  json: toJsonValue(
    operation.action === 'add'
      ? {
          id: pending.id,
          name: operation.name,
          use: operation.use,
          auth: operation.auth,
          ...operation.scope,
          value,
        }
      : { expected_revision: pending.expected_revision, value },
  ),
});
const sendOperation = async (
  account: SecretAccount,
  operation: Operation & { path: string; pending: Receipt },
  value: string | undefined,
) => {
  const { path, pending } = operation;
  try {
    const result = await requestApiJson(
      account.origin,
      account.key,
      secretPath(account, operation.action === 'add' ? '' : `/${pending.id}`),
      secretMetadataSchema,
      operationRequest(operation, pending, value),
    );
    await writeLocalJson(path, toJsonValue({ ...pending, completed: true }));
    return result;
  } catch (error) {
    if (error instanceof ApiHttpError) {
      throw error;
    }
    throw new CliError({
      code: 'SECRET_SAVE_UNCERTAIN',
      message:
        'Secret save was not confirmed. Its operation receipt is retained without the token.',
      hint: 'Repeat the same command and account from this directory. Malm checks the saved operation before requesting the token again.',
      details: { receipt_path: path, secret_id: pending.id },
    });
  }
};
/** Recover an uncertain write by its saved operation identity before asking for a token again. */
export const saveSecret = async (account: SecretAccount, request: SaveSecretRequest) => {
  const name = secretNameSchema.parse(request.name);
  const { action } = request;
  const receipt = await readReceipt(name);
  const bound = accountBinding(account);
  assertReceiptAccount(receipt.saved, bound);
  const current = await selectSecret(account, name);
  const auth = resolveAuth(request, current);
  const scope = resolveScope(request, current, auth);
  const settled = await settleReceipt(receipt, action, current);
  if (settled) {
    return settled;
  }
  if (action === 'add' && current) {
    throw new CliError({
      code: 'SECRET_EXISTS',
      message: 'This named secret already exists.',
      hint: `Reuse it in eval setup, or explicitly replace its credential with malm ${accountArguments(account).join(' ')} secrets replace ${name}.`,
    });
  }
  const operation: Operation = { name, use: request.use, action, auth, scope };
  const pending = pendingReceipt(receipt.saved, current, receiptDraft(bound, operation, current));
  if (!sameScope(pending, { auth, destinations: scope.destinations })) {
    throw new CliError({
      code: 'SECRET_RECEIPT_CONFLICT',
      message: 'Retry requires the original secret kind and destinations.',
      hint: 'Inspect the nonsecret .malm/secrets receipt and current metadata before starting another change.',
    });
  }
  await writeLocalJson(receipt.path, toJsonValue(pending));
  const value = await readValue(request, auth);
  return sendOperation(account, { ...operation, path: receipt.path, pending }, value);
};
