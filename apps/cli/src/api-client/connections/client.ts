import { receiptSchema } from './connections.schema.ts';
import { password } from '@clack/prompts';
import { mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CliError } from '../../errors.ts';
import {
  connectionMetadataSchema,
  connectionListSchema,
  connectionNameSchema,
  connectionScopeSchema,
  connectionValuesSchema,
  connectionValueSchema,
  connectionAuthSchema,
  toJsonValue,
} from '@malm/contracts';
import type { z } from 'zod';
import type { loadAccount } from '../account.ts';
import { accountArguments } from '../account.ts';
import { requestApiJson, ApiHttpError } from '../client.ts';
import { jsonHash } from '../evals/setup/definition.ts';
import { optionalLocalJson, writeLocalJson } from '../files/local.ts';

export type ConnectionAccount = Awaited<ReturnType<typeof loadAccount>>;
export type ConnectionAuth = z.infer<typeof connectionAuthSchema>;
export const connectionPath = (account: ConnectionAccount, suffix = '') =>
  `/v1/orgs/${account.identity.organization.id}/connections${suffix}`;
export const listConnections = (account: ConnectionAccount) =>
  requestApiJson(account.origin, account.key, connectionPath(account), connectionListSchema);
export const selectConnection = async (account: ConnectionAccount, name: string) =>
  (await listConnections(account)).items.find((item) => item.name === name);
export const readConnectionValues = async (
  fields: string[],
  stdin: boolean,
  human: boolean,
  raw = false,
  valueEnv?: string,
): Promise<Record<string, string>> => {
  if (!fields.length) {
    return {};
  }
  if (valueEnv !== undefined) {
    if (fields.length !== 1) {
      throw new CliError({
        code: 'CONNECTION_INPUT_INVALID',
        message: '--value-env requires exactly one credential field.',
        hint: 'Use --values-stdin with a JSON object for multiple fields.',
      });
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(valueEnv)) {
      throw new CliError({
        code: 'CONNECTION_INPUT_INVALID',
        message: '--value-env must name an environment variable.',
        hint: 'Pass the variable name, never the value, for example --value-env EXAMPLE_TOKEN.',
      });
    }
    const source = process.env[valueEnv];
    if (source === undefined) {
      throw new CliError({
        code: 'CONNECTION_INPUT_REQUIRED',
        message: `The environment variable ${valueEnv} is not set.`,
        hint: 'Export it in the current shell or supply the value through an approved stdin pipe.',
      });
    }
    const field = fields[0] ?? '';
    const parsed = connectionValuesSchema.safeParse({ [field]: source });
    if (!parsed.success) {
      throw new CliError({
        code: 'CONNECTION_INPUT_INVALID',
        message: 'The environment value is empty or invalid.',
        hint: 'Supply one non-empty value within the connection payload limit.',
      });
    }
    return parsed.data;
  }
  if (raw && fields.length !== 1) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: '--secret-stdin requires exactly one credential field.',
      hint: 'Use --values-stdin with a JSON object for multiple fields.',
    });
  }
  let value: unknown;
  if (stdin) {
    if (process.stdin.isTTY) {
      throw new CliError({
        code: 'CONNECTION_STDIN_REQUIRED',
        message: 'Use an approved secret-supplier pipe or the hidden interactive prompt.',
        hint: 'Pipe credentials from an approved secret supplier, or omit the stdin flag to use hidden terminal entry.',
      });
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      if (!(chunk instanceof Uint8Array)) {
        throw new CliError({
          code: 'CONNECTION_INPUT_INVALID',
          message: 'Credential input must be bytes.',
          hint: 'Check connections --help and supply credentials through hidden prompts or an approved stdin pipe.',
        });
      }
      size += chunk.byteLength;
      if (size > 65536) {
        throw new CliError({
          code: 'CONNECTION_INPUT_TOO_LARGE',
          message: 'Credential input exceeds 64 KiB.',
          hint: 'Reduce the credential input to at most 64 KiB; split independent connections if necessary.',
        });
      }
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      value =
        raw && fields.length === 1
          ? { [fields[0] ?? '']: text.replace(/\r?\n$/u, '') }
          : JSON.parse(text);
    } catch {
      throw new CliError({
        code: 'CONNECTION_INPUT_INVALID',
        message:
          'Pipe a JSON object containing the declared credential fields; no values were saved.',
        hint: 'For one raw value, use --secret-stdin instead. Never pass secrets in flags or agent messages.',
      });
    }
  } else if (human && process.stdin.isTTY) {
    const values: Record<string, string> = {};
    for (const field of fields) {
      const answer = await password({ message: `${field} (hidden)` });
      const parsed = connectionValueSchema.safeParse(answer);
      if (!parsed.success) {
        throw new CliError({
          code: 'CONNECTION_INPUT_REQUIRED',
          message: 'Credential entry was cancelled or empty; no values were saved.',
          hint: 'Retry with the declared fields through hidden prompts or an approved secret supplier.',
        });
      }
      values[field] = parsed.data;
    }
    value = values;
  }
  const parsed = connectionValuesSchema.safeParse(value);
  if (
    !parsed.success ||
    JSON.stringify(Object.keys(parsed.data).sort()) !== JSON.stringify([...fields].sort())
  ) {
    throw new CliError({
      code: 'CONNECTION_INPUT_REQUIRED',
      message: 'Supply exactly the declared credential fields.',
      hint: 'Use hidden prompts, --values-stdin for JSON, or --secret-stdin for one raw value.',
      details: { fields: fields.map((name) => ({ path: [name], code: 'required' })) },
    });
  }
  return parsed.data;
};
/** One comparison for a connection's credential scheme and approved destinations. */
const sameScope = (
  left: { auth: ConnectionAuth; destinations: string[] },
  right: { auth: ConnectionAuth; destinations: string[] },
) =>
  jsonHash(left.auth) === jsonHash(right.auth) &&
  jsonHash(left.destinations) === jsonHash(right.destinations);
/** Recover an uncertain write by its saved operation identity before asking for a token again. */
export const saveConnection = async (
  account: ConnectionAccount,
  nameInput: string,
  action: 'add' | 'replace' | 'delete',
  options: {
    destinations?: string[];
    fields?: string[];
    auth?: ConnectionAuth;
    valuesStdin?: boolean;
    secretStdin?: boolean;
    valueEnv?: string;
  },
  human: boolean,
) => {
  const name = connectionNameSchema.parse(nameInput);
  const directory = resolve('.malm', 'connections');
  const path = join(directory, `${name}.json`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const saved = await optionalLocalJson(path, receiptSchema);
  const bound = {
    origin: account.origin,
    profile: account.profile,
    org_id: account.identity.organization.id,
  };
  if (
    saved &&
    (saved.origin !== bound.origin ||
      saved.profile !== bound.profile ||
      saved.org_id !== bound.org_id)
  ) {
    throw new CliError({
      code: 'CONNECTION_RECEIPT_SCOPE',
      message: 'The connection receipt belongs to another API/profile/organization.',
      hint: 'Use the original account and directory to reconcile it. No secret was sent.',
    });
  }
  const current = await selectConnection(account, name);
  if (action !== 'add' && !current) {
    throw new CliError({
      code: 'CONNECTION_NOT_FOUND',
      message: 'No connection has this name in the selected organization.',
      hint: 'Run connections list with the intended profile, API origin and organization.',
    });
  }
  const auth =
    action === 'add'
      ? (options.auth ??
        connectionAuthSchema.parse({
          type: 'static',
          // Without --field, a static Connection holds the single `value` field eval.json references.
          fields:
            options.valueEnv === undefined && options.fields?.length ? options.fields : ['value'],
        }))
      : current?.auth;
  if (!auth) {
    throw new CliError({
      code: 'CONNECTION_NOT_FOUND',
      message: 'Select an existing connection.',
      hint: 'Run connections list with the intended profile, API origin and organization.',
    });
  }
  if (options.valueEnv !== undefined && (auth.type !== 'static' || auth.fields.length !== 1)) {
    throw new CliError({
      code: 'CONNECTION_INPUT_INVALID',
      message: '--value-env requires a static connection with exactly one field.',
      hint: 'Use --values-stdin with a JSON object for multiple fields, or --oauth-config for OAuth.',
    });
  }
  const scope = connectionScopeSchema.parse({
    destinations: action === 'add' ? options.destinations : current?.destinations,
  });
  if (
    action === 'add' &&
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
  if (
    saved &&
    !saved.completed &&
    saved.action === action &&
    current &&
    current.id === saved.id &&
    (action === 'add' ? current.revision === 1 : current.revision !== saved.expected_revision)
  ) {
    throw new CliError({
      code: 'CONNECTION_RECEIPT_CONFLICT',
      message:
        'The connection changed after an uncertain operation. No newer revision was overwritten.',
      hint: `Read the current connection metadata and review ${path}. Only after deciding to start a new change, archive that nonsecret receipt and repeat the command. Never discard an uncertain receipt automatically.`,
      details: { receipt_path: path },
    });
  }
  if (
    saved &&
    current?.id === saved.id &&
    saved.action === action &&
    (action === 'add' || !saved.completed)
  ) {
    await writeLocalJson(path, toJsonValue({ ...saved, completed: true }));
    return current;
  }
  if (saved && current && current.id !== saved.id) {
    throw new CliError({
      code: 'CONNECTION_RECEIPT_CONFLICT',
      message: 'The saved connection identity differs from this organization connection.',
      hint: 'Inspect the receipt and current connection before retrying; no token was sent.',
    });
  }
  if (action === 'delete' && current?.status === 'disabled') {
    return current;
  }
  if (action === 'add' && current) {
    throw new CliError({
      code: 'CONNECTION_EXISTS',
      message: 'This named connection already exists.',
      hint: `Reuse it in eval setup, or explicitly replace its credential with malm ${accountArguments(account).join(' ')} connections replace ${name}.`,
    });
  }
  const pending =
    saved &&
    !saved.completed &&
    saved.action === action &&
    (!current || saved.expected_revision === current.revision)
      ? saved
      : receiptSchema.parse({
          ...bound,
          ...scope,
          auth,
          name,
          id: current?.id ?? randomUUID(),
          action,
          expected_revision: current?.revision ?? 0,
        });
  if (!sameScope(pending, { auth, destinations: scope.destinations })) {
    throw new CliError({
      code: 'CONNECTION_RECEIPT_CONFLICT',
      message: 'Retry requires the original connection fields and destinations.',
      hint: 'Inspect the nonsecret .malm/connections receipt and current metadata before starting another change.',
    });
  }
  await writeLocalJson(path, toJsonValue(pending));
  const fields =
    auth.type === 'static' ? auth.fields : auth.client_auth === 'none' ? [] : ['client_secret'];
  const credentials =
    action === 'delete'
      ? undefined
      : await readConnectionValues(
          fields,
          options.valuesStdin === true || options.secretStdin === true,
          human,
          options.secretStdin === true,
          options.valueEnv,
        );
  try {
    const result = await requestApiJson(
      account.origin,
      account.key,
      connectionPath(account, action === 'add' ? '' : `/${pending.id}`),
      connectionMetadataSchema,
      {
        method: action === 'add' ? 'POST' : action === 'replace' ? 'PUT' : 'DELETE',
        statuses: action === 'add' ? [201] : [200],
        json: toJsonValue(
          action === 'add'
            ? {
                id: pending.id,
                name,
                auth,
                ...scope,
                credentials,
              }
            : {
                expected_revision: pending.expected_revision,
                ...(credentials ? { credentials } : {}),
              },
        ),
      },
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
