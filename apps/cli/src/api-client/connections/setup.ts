import { confirm, text, select } from '@clack/prompts';
import { CliError } from '../../errors.ts';
import {
  MTEST_LINEAR_ENDPOINT,
  observationConnectionReference,
  type EvalConfigDraft,
} from '@malm/eval-contracts';
import { connectionScopeSchema, connectionAuthSchema } from '@malm/contracts';
import {
  selectConnection,
  saveConnection,
  type ConnectionAccount,
  type ConnectionAuth,
} from './client.ts';
import { authorizeConnection } from './commands.ts';

type Connection = NonNullable<Awaited<ReturnType<typeof selectConnection>>>;
type EnvironmentReference = Extract<
  NonNullable<EvalConfigDraft['env']>[string],
  { kind: 'connection' }
>;
type ObserverReference = ReturnType<typeof observationConnectionReference>[number];
type PinnedReference = { name: string; id?: string | undefined; revision?: number | undefined };
/** How setup binds connections: prompts only for a human, re-pins only on refresh. */
type SetupConnectionOptions = { human: boolean; refresh: boolean };
const linearOrigin = new URL(MTEST_LINEAR_ENDPOINT).origin;
type SetupContext = SetupConnectionOptions & {
  config: EvalConfigDraft;
  account: ConnectionAccount;
  checks: Record<string, string>;
};

/** Records the check for a reference and whether its existing pin is kept as is. */
const recordPinCheck = (context: SetupContext, ref: PinnedReference, connection?: Connection) => {
  context.checks[ref.name] = 'not_checked';
  if (!ref.id || context.refresh) {
    return false;
  }
  context.checks[ref.name] =
    connection?.id === ref.id &&
    connection.revision === ref.revision &&
    connection.status === 'active'
      ? connection.check_status
      : 'changed_or_disabled';
  return true;
};
const isRebind = (ref: PinnedReference, connection: Connection) =>
  Boolean(ref.id) && (ref.id !== connection.id || ref.revision !== connection.revision);
const organizationLabel = (account: ConnectionAccount) =>
  (account.identity.organization.name ?? account.identity.organization.id).replaceAll(
    /\p{Cc}/gu,
    ' ',
  );
const promptDestinations = async (config: EvalConfigDraft) => {
  const origin =
    config.interface.kind === 'mcp-http'
      ? new URL(config.interface.url).origin
      : await text({
          message: 'Allowed HTTPS origins, separated by commas (not secret)',
          placeholder: 'https://api.example.com',
        });
  if (typeof origin !== 'string') {
    return undefined;
  }
  return connectionScopeSchema.parse({
    destinations: origin.split(',').map((value) => value.trim()),
  }).destinations;
};
const promptAuthType = () =>
  select({
    message: 'How does this interface authenticate?',
    options: [
      { value: 'static', label: 'API key, token or named secret fields' },
      { value: 'authorization_code', label: 'OAuth browser consent' },
      { value: 'device_code', label: 'OAuth device-code consent' },
    ],
  });
const referencedFields = (config: EvalConfigDraft, name: string) => [
  ...new Set(
    Object.values(config.env ?? {}).flatMap((value) =>
      value.kind === 'connection' && value.name === name ? [value.field] : [],
    ),
  ),
];
const promptOAuthClient = async () => {
  const issuer = await text({ message: 'OAuth issuer URL' });
  const clientId = await text({ message: 'Registered OAuth client ID (public/native client)' });
  return typeof issuer === 'string' && typeof clientId === 'string'
    ? { issuer, clientId }
    : undefined;
};
const promptOAuth = async (config: EvalConfigDraft, type: string) => {
  const automatic = type === 'authorization_code' && config.interface.kind === 'mcp-http';
  const client = automatic ? { issuer: undefined, clientId: undefined } : await promptOAuthClient();
  const scopes = await text({
    message: 'Requested OAuth scopes, separated by spaces',
    defaultValue: '',
  });
  if (!client || typeof scopes !== 'string') {
    return undefined;
  }
  return connectionAuthSchema.parse({
    type: 'oauth2',
    issuer: client.issuer,
    client_id: client.clientId,
    flow: type,
    scopes: scopes.split(/\s+/u).filter(Boolean),
    client_auth: 'none',
    ...(config.interface.kind === 'mcp-http' ? { resource: config.interface.url } : {}),
  });
};
const promptAuth = async (
  config: EvalConfigDraft,
  fields: string[],
  type: string,
): Promise<ConnectionAuth | undefined> => {
  const auth = connectionAuthSchema.parse({ type: 'static', fields });
  return type === 'static' ? auth : promptOAuth(config, type);
};
const announceConsent = async (account: ConnectionAccount, name: string) => {
  const consent = await authorizeConnection(account, name);
  const code = consent.user_code ? ` (${consent.user_code})` : '';
  process.stderr.write(
    `Complete consent: ${consent.authorization_url ?? consent.verification_uri ?? ''}${code}\nThen repeat eval setup. No evaluation was started.\n`,
  );
};
/** Interactively creates a missing connection; undefined when the user cancels any prompt. */
const createSetupConnection = async ({ config, account }: SetupContext, name: string) => {
  const save = await confirm({
    message: `Save ${name} in ${organizationLabel(account)} (${account.identity.organization.id})?`,
  });
  if (save !== true) {
    return undefined;
  }
  const destinations = await promptDestinations(config);
  if (!destinations) {
    return undefined;
  }
  const type = await promptAuthType();
  if (typeof type !== 'string') {
    return undefined;
  }
  const fields = referencedFields(config, name);
  const auth = await promptAuth(config, fields, type);
  if (!auth) {
    return undefined;
  }
  const connection = await saveConnection(account, {
    name,
    action: 'add',
    use: 'trial',
    destinations,
    fields,
    auth,
    human: true,
  });
  if (connection.auth.type === 'oauth2') {
    await announceConsent(account, name);
  }
  return connection;
};
const assertEnvironmentConnection = (
  config: EvalConfigDraft,
  ref: EnvironmentReference,
  connection: Connection,
) => {
  if (
    !connection.fields.includes(ref.field) ||
    (config.interface.kind === 'mcp-http' &&
      !connection.destinations.includes(new URL(config.interface.url).origin))
  ) {
    throw new CliError({
      code: 'CONNECTION_SCOPE_MISMATCH',
      message: 'This connection does not authorize the selected field or MCP origin.',
      hint: 'Select the correct connection or create another name with the intended fields and destinations.',
    });
  }
  if (connection.status !== 'active') {
    throw new CliError({
      code: 'CONNECTION_DISABLED',
      message: 'The selected connection is disabled. Replace it explicitly before reuse.',
      hint: 'Explicitly replace this connection, then use eval setup --refresh-connections for future executions.',
    });
  }
};
/** The connection an environment reference should pin, or undefined to leave it unchanged. */
const environmentConnection = async (context: SetupContext, ref: EnvironmentReference) => {
  const found = await selectConnection(context.account, ref.name);
  if (recordPinCheck(context, ref, found)) {
    return undefined;
  }
  const connection =
    !found && context.human ? await createSetupConnection(context, ref.name) : found;
  if (!connection) {
    return undefined;
  }
  assertEnvironmentConnection(context.config, ref, connection);
  if (
    isRebind(ref, connection) &&
    context.human &&
    (await confirm({
      message: `Rebind ${ref.name} to revision ${String(connection.revision)}? Existing executions keep their original revision.`,
    })) !== true
  ) {
    return undefined;
  }
  context.checks[ref.name] = connection.check_status;
  return connection;
};
const assertObserverConnection = (
  connection: Connection,
  ref: ObserverReference,
  ids: Set<string>,
) => {
  if (
    connection.auth.type !== 'static' ||
    !connection.fields.includes(ref.field) ||
    !connection.destinations.includes(linearOrigin) ||
    ids.has(connection.id)
  ) {
    throw new CliError({
      code: 'CONNECTION_SCOPE_MISMATCH',
      message:
        'The observer connection must be a separate static Connection for the readonly field and https://api.linear.app.',
      hint: 'Create a distinct read-only Linear connection, then repeat eval setup.',
    });
  }
  if (connection.status !== 'active') {
    throw new CliError({
      code: 'CONNECTION_DISABLED',
      message: 'The selected observer connection is disabled. Replace it explicitly before reuse.',
      hint: 'Create an active read-only Linear connection, then repeat eval setup.',
    });
  }
};
const observerConnection = async (
  context: SetupContext,
  ref: ObserverReference,
  environmentIds: Set<string>,
) => {
  const connection = await selectConnection(context.account, ref.name);
  if (recordPinCheck(context, ref, connection) || !connection) {
    return undefined;
  }
  assertObserverConnection(connection, ref, environmentIds);
  if (
    isRebind(ref, connection) &&
    context.human &&
    (await confirm({
      message: `Rebind observer connection ${ref.name} to revision ${String(connection.revision)}? Existing executions keep their original revision.`,
    })) !== true
  ) {
    return undefined;
  }
  context.checks[ref.name] = connection.check_status;
  return connection;
};
const bindObserverConnections = async (context: SetupContext) => {
  const { config } = context;
  const environmentIds = new Set(
    Object.values(config.env ?? {}).flatMap((value) =>
      value.kind === 'connection' && value.id ? [value.id] : [],
    ),
  );
  for (const ref of observationConnectionReference(config)) {
    const scenario = config.scenarios.find(
      (entry) => 'observation' in entry && entry.observation?.read_connection === ref,
    );
    const observation = scenario && 'observation' in scenario ? scenario.observation : undefined;
    if (!observation) {
      continue;
    }
    const connection = await observerConnection(context, ref, environmentIds);
    if (connection) {
      observation.read_connection = { ...ref, id: connection.id, revision: connection.revision };
    }
  }
};

/** Named field bindings are explicit; setup never substitutes another connection or grant. */
export const attachSetupConnections = async (
  config: EvalConfigDraft,
  account: ConnectionAccount,
  options: SetupConnectionOptions,
) => {
  const context: SetupContext = { ...options, config, account, checks: {} };
  // Bound connections are written back into this same object, which `config.env` holds.
  const environment = config.env ?? {};
  for (const [name, ref] of Object.entries(environment)) {
    if (ref.kind !== 'connection') {
      continue;
    }
    const connection = await environmentConnection(context, ref);
    if (connection) {
      environment[name] = { ...ref, id: connection.id, revision: connection.revision };
    }
  }
  await bindObserverConnections(context);
  return context.checks;
};
