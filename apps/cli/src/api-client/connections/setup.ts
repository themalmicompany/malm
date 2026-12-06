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

/** Named field bindings are explicit; setup never substitutes another connection or grant. */
export const attachSetupConnections = async (
  config: EvalConfigDraft,
  account: ConnectionAccount,
  human: boolean,
  refresh: boolean,
) => {
  const checks: Record<string, string> = {};
  for (const [name, ref] of Object.entries(config.env ?? {})) {
    if (ref.kind !== 'connection') {
      continue;
    }
    let connection = await selectConnection(account, ref.name);
    checks[ref.name] = 'not_checked';
    if (ref.id && !refresh) {
      checks[ref.name] =
        connection?.id === ref.id &&
        connection.revision === ref.revision &&
        connection.status === 'active'
          ? connection.check_status
          : 'changed_or_disabled';
      continue;
    }
    if (!connection && human) {
      if (
        (await confirm({
          message: `Save ${ref.name} in ${(account.identity.organization.name ?? account.identity.organization.id).replace(/\p{Cc}/gu, ' ')} (${account.identity.organization.id})?`,
        })) !== true
      ) {
        continue;
      }
      const origin =
        config.interface.kind === 'mcp-http'
          ? new URL(config.interface.url).origin
          : await text({
              message: 'Allowed HTTPS origins, separated by commas (not secret)',
              placeholder: 'https://api.example.com',
            });
      if (typeof origin !== 'string') {
        continue;
      }
      const { destinations } = connectionScopeSchema.parse({
        destinations: origin.split(',').map((value) => value.trim()),
      });
      const type = await select({
        message: 'How does this interface authenticate?',
        options: [
          { value: 'static', label: 'API key, token or named secret fields' },
          { value: 'authorization_code', label: 'OAuth browser consent' },
          { value: 'device_code', label: 'OAuth device-code consent' },
        ],
      });
      if (typeof type !== 'string') {
        continue;
      }
      const fields = [
        ...new Set(
          Object.values(config.env ?? {}).flatMap((value) =>
            value.kind === 'connection' && value.name === ref.name ? [value.field] : [],
          ),
        ),
      ];
      let auth: ConnectionAuth = connectionAuthSchema.parse({ type: 'static', fields });
      if (type !== 'static') {
        const automatic = type === 'authorization_code' && config.interface.kind === 'mcp-http';
        const issuer = automatic ? undefined : await text({ message: 'OAuth issuer URL' }),
          clientId = automatic
            ? undefined
            : await text({ message: 'Registered OAuth client ID (public/native client)' }),
          scopes = await text({
            message: 'Requested OAuth scopes, separated by spaces',
            defaultValue: '',
          });
        if (
          (!automatic && (typeof issuer !== 'string' || typeof clientId !== 'string')) ||
          typeof scopes !== 'string'
        ) {
          continue;
        }
        auth = connectionAuthSchema.parse({
          type: 'oauth2',
          issuer,
          client_id: clientId,
          flow: type,
          scopes: scopes.split(/\s+/u).filter(Boolean),
          client_auth: 'none',
          ...(config.interface.kind === 'mcp-http' ? { resource: config.interface.url } : {}),
        });
      }
      connection = await saveConnection(
        account,
        ref.name,
        'add',
        { destinations, fields, auth },
        true,
      );
      if (connection.auth.type === 'oauth2') {
        const consent = await authorizeConnection(account, ref.name);
        process.stderr.write(
          `Complete consent: ${consent.authorization_url ?? consent.verification_uri ?? ''}${consent.user_code ? ` (${consent.user_code})` : ''}\nThen repeat eval setup. No evaluation was started.\n`,
        );
      }
    }
    if (!connection) {
      continue;
    }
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
    if (
      ref.id &&
      (ref.id !== connection.id || ref.revision !== connection.revision) &&
      human &&
      (await confirm({
        message: `Rebind ${ref.name} to revision ${String(connection.revision)}? Existing executions keep their original revision.`,
      })) !== true
    ) {
      continue;
    }
    checks[ref.name] = connection.check_status;
    const environment = config.env;
    if (!environment) {
      throw new Error('Connection binding requires an environment.');
    }
    environment[name] = { ...ref, id: connection.id, revision: connection.revision };
  }
  const linearOrigin = new URL(MTEST_LINEAR_ENDPOINT).origin;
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
    const connection = await selectConnection(account, ref.name);
    checks[ref.name] = 'not_checked';
    if (ref.id && !refresh) {
      checks[ref.name] =
        connection?.id === ref.id &&
        connection.revision === ref.revision &&
        connection.status === 'active'
          ? connection.check_status
          : 'changed_or_disabled';
      continue;
    }
    if (!connection) {
      continue;
    }
    if (
      connection.auth.type !== 'static' ||
      !connection.fields.includes(ref.field) ||
      !connection.destinations.includes(linearOrigin) ||
      environmentIds.has(connection.id)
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
        message:
          'The selected observer connection is disabled. Replace it explicitly before reuse.',
        hint: 'Create an active read-only Linear connection, then repeat eval setup.',
      });
    }
    if (
      ref.id &&
      (ref.id !== connection.id || ref.revision !== connection.revision) &&
      human &&
      (await confirm({
        message: `Rebind observer connection ${ref.name} to revision ${String(connection.revision)}? Existing executions keep their original revision.`,
      })) !== true
    ) {
      continue;
    }
    checks[ref.name] = connection.check_status;
    observation.read_connection = {
      ...ref,
      id: connection.id,
      revision: connection.revision,
    };
  }
  return checks;
};
