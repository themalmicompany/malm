import { confirm, text, select } from '@clack/prompts';
import { CliError } from '../../errors.ts';
import {
  MTEST_LINEAR_ENDPOINT,
  observationSecretReference,
  type EvalConfigDraft,
} from '@malm/eval-contracts';
import { secretScopeSchema, secretAuthSchema } from '@malm/contracts';
import { selectSecret, saveSecret, type SecretAccount, type SecretAuth } from './client.ts';
import { authorizeSecret } from './commands.ts';

type Secret = NonNullable<Awaited<ReturnType<typeof selectSecret>>>;
type EnvironmentReference = Extract<
  NonNullable<EvalConfigDraft['env']>[string],
  { kind: 'secret' }
>;
type ObserverReference = ReturnType<typeof observationSecretReference>[number];
type PinnedReference = { name: string; id?: string | undefined; revision?: number | undefined };
/** How setup binds secrets: prompts only for a human, re-pins only on refresh. */
type SetupSecretOptions = { human: boolean; refresh: boolean };
const linearOrigin = new URL(MTEST_LINEAR_ENDPOINT).origin;
type SetupContext = SetupSecretOptions & {
  config: EvalConfigDraft;
  account: SecretAccount;
  checks: Record<string, string>;
};

/** Records the check for a reference and whether its existing pin is kept as is. */
const recordPinCheck = (context: SetupContext, ref: PinnedReference, secret?: Secret) => {
  context.checks[ref.name] = 'not_checked';
  if (!ref.id || context.refresh) {
    return false;
  }
  context.checks[ref.name] =
    secret?.id === ref.id && secret.revision === ref.revision && secret.status === 'active'
      ? secret.check_status
      : 'changed_or_disabled';
  return true;
};
const isRebind = (ref: PinnedReference, secret: Secret) =>
  Boolean(ref.id) && (ref.id !== secret.id || ref.revision !== secret.revision);
const organizationLabel = (account: SecretAccount) =>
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
  return secretScopeSchema.parse({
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
      value.kind === 'secret' && value.name === name ? [value.field] : [],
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
  return secretAuthSchema.parse({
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
): Promise<SecretAuth | undefined> => {
  const auth = secretAuthSchema.parse({ type: 'static', fields });
  return type === 'static' ? auth : promptOAuth(config, type);
};
const announceConsent = async (account: SecretAccount, name: string) => {
  const consent = await authorizeSecret(account, name);
  const code = consent.user_code ? ` (${consent.user_code})` : '';
  process.stderr.write(
    `Complete consent: ${consent.authorization_url ?? consent.verification_uri ?? ''}${code}\nThen repeat eval setup. No evaluation was started.\n`,
  );
};
/** Interactively creates a missing secret; undefined when the user cancels any prompt. */
const createSetupSecret = async ({ config, account }: SetupContext, name: string) => {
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
  const secret = await saveSecret(account, {
    name,
    action: 'add',
    use: 'trial',
    destinations,
    fields,
    auth,
    human: true,
  });
  if (secret.auth.type === 'oauth2') {
    await announceConsent(account, name);
  }
  return secret;
};
const assertEnvironmentSecret = (
  config: EvalConfigDraft,
  ref: EnvironmentReference,
  secret: Secret,
) => {
  if (
    !secret.fields.includes(ref.field) ||
    (config.interface.kind === 'mcp-http' &&
      !secret.destinations.includes(new URL(config.interface.url).origin))
  ) {
    throw new CliError({
      code: 'SECRET_SCOPE_MISMATCH',
      message: 'This secret does not authorize the selected field or MCP origin.',
      hint: 'Select the correct secret or create another name with the intended fields and destinations.',
    });
  }
  if (secret.status !== 'active') {
    throw new CliError({
      code: 'SECRET_DISABLED',
      message: 'The selected secret is disabled. Replace it explicitly before reuse.',
      hint: 'Explicitly replace this secret, then use eval setup --refresh-secrets for future executions.',
    });
  }
};
/** The secret an environment reference should pin, or undefined to leave it unchanged. */
const environmentSecret = async (context: SetupContext, ref: EnvironmentReference) => {
  const found = await selectSecret(context.account, ref.name);
  if (recordPinCheck(context, ref, found)) {
    return undefined;
  }
  const secret = !found && context.human ? await createSetupSecret(context, ref.name) : found;
  if (!secret) {
    return undefined;
  }
  assertEnvironmentSecret(context.config, ref, secret);
  if (
    isRebind(ref, secret) &&
    context.human &&
    (await confirm({
      message: `Rebind ${ref.name} to revision ${String(secret.revision)}? Existing executions keep their original revision.`,
    })) !== true
  ) {
    return undefined;
  }
  context.checks[ref.name] = secret.check_status;
  return secret;
};
const assertObserverSecret = (secret: Secret, ref: ObserverReference, ids: Set<string>) => {
  if (
    secret.auth.type !== 'static' ||
    !secret.fields.includes(ref.field) ||
    !secret.destinations.includes(linearOrigin) ||
    ids.has(secret.id)
  ) {
    throw new CliError({
      code: 'SECRET_SCOPE_MISMATCH',
      message:
        'The observer secret must be a separate static Secret for the readonly field and https://api.linear.app.',
      hint: 'Create a distinct read-only Linear secret, then repeat eval setup.',
    });
  }
  if (secret.status !== 'active') {
    throw new CliError({
      code: 'SECRET_DISABLED',
      message: 'The selected observer secret is disabled. Replace it explicitly before reuse.',
      hint: 'Create an active read-only Linear secret, then repeat eval setup.',
    });
  }
};
const observerSecret = async (
  context: SetupContext,
  ref: ObserverReference,
  environmentIds: Set<string>,
) => {
  const secret = await selectSecret(context.account, ref.name);
  if (recordPinCheck(context, ref, secret) || !secret) {
    return undefined;
  }
  assertObserverSecret(secret, ref, environmentIds);
  if (
    isRebind(ref, secret) &&
    context.human &&
    (await confirm({
      message: `Rebind observer secret ${ref.name} to revision ${String(secret.revision)}? Existing executions keep their original revision.`,
    })) !== true
  ) {
    return undefined;
  }
  context.checks[ref.name] = secret.check_status;
  return secret;
};
const bindObserverSecrets = async (context: SetupContext) => {
  const { config } = context;
  const environmentIds = new Set(
    Object.values(config.env ?? {}).flatMap((value) =>
      value.kind === 'secret' && value.id ? [value.id] : [],
    ),
  );
  for (const ref of observationSecretReference(config)) {
    const scenario = config.scenarios.find(
      (entry) => 'observation' in entry && entry.observation?.read_secret === ref,
    );
    const observation = scenario && 'observation' in scenario ? scenario.observation : undefined;
    if (!observation) {
      continue;
    }
    const secret = await observerSecret(context, ref, environmentIds);
    if (secret) {
      observation.read_secret = { ...ref, id: secret.id, revision: secret.revision };
    }
  }
};

/** Named field bindings are explicit; setup never substitutes another secret or grant. */
export const attachSetupSecrets = async (
  config: EvalConfigDraft,
  account: SecretAccount,
  options: SetupSecretOptions,
) => {
  const context: SetupContext = { ...options, config, account, checks: {} };
  // Bound secrets are written back into this same object, which `config.env` holds.
  const environment = config.env ?? {};
  for (const [name, ref] of Object.entries(environment)) {
    if (ref.kind !== 'secret') {
      continue;
    }
    const secret = await environmentSecret(context, ref);
    if (secret) {
      environment[name] = { ...ref, id: secret.id, revision: secret.revision };
    }
  }
  await bindObserverSecrets(context);
  return context.checks;
};
