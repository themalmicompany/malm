import type { receiptSchema } from './connections.schema.ts';
import { randomUUID } from 'node:crypto';
import { CliError } from '../../errors.ts';
import {
  connectionMetadataSchema,
  connectionListSchema,
  connectionNameSchema,
  connectionScopeSchema,
  connectionAuthSchema,
  toJsonValue,
  type connectionUseSchema,
} from '@malm/contracts';
import type { z } from 'zod';
import type { loadAccount } from '../account.ts';
import { accountArguments } from '../account.ts';
import { requestApiJson, ApiHttpError } from '../client.ts';
import { jsonHash } from '../evals/setup/definition.ts';
import { writeLocalJson } from '../files/local.ts';
import { readConnectionValues } from './values.ts';
import {
  assertReceiptAccount,
  pendingReceipt,
  readReceipt,
  settleReceipt,
  type ConnectionMetadata,
  type SaveAction,
} from './receipt.ts';

export type ConnectionAccount = Awaited<ReturnType<typeof loadAccount>>;
export type ConnectionAuth = z.infer<typeof connectionAuthSchema>;
type ConnectionUse = z.infer<typeof connectionUseSchema>;
type Receipt = z.infer<typeof receiptSchema>;
/** One add, replace or delete of a named connection and where its credentials come from. */
type SaveConnectionRequest = {
  name: string;
  action: SaveAction;
  human: boolean;
  /** Required by `add`; `replace` and `delete` keep the stored use. */
  use?: ConnectionUse;
  destinations?: string[];
  fields?: string[];
  auth?: ConnectionAuth;
  valuesStdin?: boolean;
  secretStdin?: boolean;
  fromEnv?: string;
};
type Operation = {
  name: string;
  use: ConnectionUse | undefined;
  action: SaveAction;
  auth: ConnectionAuth;
  scope: z.infer<typeof connectionScopeSchema>;
};

export const connectionPath = (account: ConnectionAccount, suffix = '') =>
  `/v1/orgs/${account.identity.organization.id}/connections${suffix}`;
export const listConnections = (account: ConnectionAccount) =>
  requestApiJson(account.origin, account.key, connectionPath(account), connectionListSchema);
export const selectConnection = async (account: ConnectionAccount, name: string) =>
  (await listConnections(account)).items.find((item) => item.name === name);
const accountBinding = (account: ConnectionAccount) => ({
  origin: account.origin,
  profile: account.profile,
  org_id: account.identity.organization.id,
});
const receiptDraft = (
  bound: ReturnType<typeof accountBinding>,
  operation: Operation,
  current: ConnectionMetadata | undefined,
) => ({
  ...bound,
  ...operation.scope,
  auth: operation.auth,
  name: operation.name,
  id: current?.id ?? randomUUID(),
  action: operation.action,
  expected_revision: current?.revision ?? 0,
});
/** One comparison for a connection's credential scheme and approved destinations. */
const sameScope = (
  left: { auth: ConnectionAuth; destinations: string[] },
  right: { auth: ConnectionAuth; destinations: string[] },
) =>
  jsonHash(left.auth) === jsonHash(right.auth) &&
  jsonHash(left.destinations) === jsonHash(right.destinations);
const addedAuth = (request: SaveConnectionRequest) =>
  request.auth ??
  connectionAuthSchema.parse({
    type: 'static',
    // Without --field, a static Connection holds the single `value` field eval.json references.
    fields: request.fromEnv === undefined && request.fields?.length ? request.fields : ['value'],
  });
const assertFromEnvTarget = (fromEnv: string | undefined, auth: ConnectionAuth) => {
  if (fromEnv !== undefined && (auth.type !== 'static' || auth.fields.length !== 1)) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: '--from-env requires a static connection with exactly one field.',
      hint: 'Use --values-stdin with a JSON object for multiple fields, or --oauth-config for OAuth.',
    });
  }
};
const resolveAuth = (request: SaveConnectionRequest, current: ConnectionMetadata | undefined) => {
  if (request.action !== 'add' && !current) {
    throw new CliError({
      code: 'CONNECTION_NOT_FOUND',
      message: 'No connection has this name in the selected organization.',
      hint: 'Run connections list with the intended profile, API origin and organization.',
    });
  }
  const auth = request.action === 'add' ? addedAuth(request) : current?.auth;
  if (!auth) {
    throw new CliError({
      code: 'CONNECTION_NOT_FOUND',
      message: 'Select an existing connection.',
      hint: 'Run connections list with the intended profile, API origin and organization.',
    });
  }
  assertFromEnvTarget(request.fromEnv, auth);
  return auth;
};
const resolveScope = (
  request: SaveConnectionRequest,
  current: ConnectionMetadata | undefined,
  auth: ConnectionAuth,
) => {
  const scope = connectionScopeSchema.parse({
    destinations: request.action === 'add' ? request.destinations : current?.destinations,
  });
  if (
    request.action === 'add' &&
    current &&
    !sameScope(current, { auth, destinations: scope.destinations })
  ) {
    throw new CliError({
      code: 'CONNECTION_SCOPE_MISMATCH',
      message:
        'The name belongs to different credential fields or destinations; no secret was sent.',
      hint: 'Select the correct connection or create another name with the intended fields and destinations.',
    });
  }
  return scope;
};
const credentialFields = (auth: ConnectionAuth) =>
  auth.type === 'static' ? auth.fields : auth.client_auth === 'none' ? [] : ['client_secret'];
const readCredentials = (request: SaveConnectionRequest, auth: ConnectionAuth) =>
  request.action === 'delete'
    ? undefined
    : readConnectionValues(credentialFields(auth), {
        stdin: request.valuesStdin === true || request.secretStdin === true,
        human: request.human,
        raw: request.secretStdin === true,
        fromEnv: request.fromEnv,
      });
const requestMethods = { add: 'POST', replace: 'PUT', delete: 'DELETE' } as const;
const operationRequest = (
  operation: Operation,
  pending: Receipt,
  credentials: Record<string, string> | undefined,
) => ({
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
          credentials,
        }
      : {
          expected_revision: pending.expected_revision,
          ...(credentials ? { credentials } : {}),
        },
  ),
});
const sendOperation = async (
  account: ConnectionAccount,
  operation: Operation & { path: string; pending: Receipt },
  credentials: Record<string, string> | undefined,
) => {
  const { path, pending } = operation;
  try {
    const result = await requestApiJson(
      account.origin,
      account.key,
      connectionPath(account, operation.action === 'add' ? '' : `/${pending.id}`),
      connectionMetadataSchema,
      operationRequest(operation, pending, credentials),
    );
    await writeLocalJson(path, toJsonValue({ ...pending, completed: true }));
    return result;
  } catch (error) {
    if (error instanceof ApiHttpError) {
      throw error;
    }
    throw new CliError({
      code: 'CONNECTION_SAVE_UNCERTAIN',
      message:
        'Connection save was not confirmed. Its operation receipt is retained without the token.',
      hint: 'Repeat the same command and account from this directory. Malm checks the saved operation before requesting the token again.',
      details: { receipt_path: path, connection_id: pending.id },
    });
  }
};
/** Recover an uncertain write by its saved operation identity before asking for a token again. */
export const saveConnection = async (
  account: ConnectionAccount,
  request: SaveConnectionRequest,
) => {
  const name = connectionNameSchema.parse(request.name);
  const { action } = request;
  const receipt = await readReceipt(name);
  const bound = accountBinding(account);
  assertReceiptAccount(receipt.saved, bound);
  const current = await selectConnection(account, name);
  const auth = resolveAuth(request, current);
  const scope = resolveScope(request, current, auth);
  const settled = await settleReceipt(receipt, action, current);
  if (settled) {
    return settled;
  }
  if (action === 'add' && current) {
    throw new CliError({
      code: 'CONNECTION_EXISTS',
      message: 'This named connection already exists.',
      hint: `Reuse it in eval setup, or explicitly replace its credential with malm ${accountArguments(account).join(' ')} connections replace ${name}.`,
    });
  }
  const operation: Operation = { name, use: request.use, action, auth, scope };
  const pending = pendingReceipt(receipt.saved, current, receiptDraft(bound, operation, current));
  if (!sameScope(pending, { auth, destinations: scope.destinations })) {
    throw new CliError({
      code: 'CONNECTION_RECEIPT_CONFLICT',
      message: 'Retry requires the original connection fields and destinations.',
      hint: 'Inspect the nonsecret .malm/connections receipt and current metadata before starting another change.',
    });
  }
  await writeLocalJson(receipt.path, toJsonValue(pending));
  const credentials = await readCredentials(request, auth);
  return sendOperation(account, { ...operation, path: receipt.path, pending }, credentials);
};
