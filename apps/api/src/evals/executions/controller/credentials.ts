import { join } from 'node:path';
import type { z } from 'zod';
import type { Database, Transaction } from '../../../database/connection.ts';
import {
  ApiError,
  canonicalJson,
  connectionRedactionValues,
  isReservedEnvironmentName,
  toJsonValue,
} from '@malm/contracts';
import { evalAgentCredentialEnv } from '@malm/eval-contracts';
import type {
  EvalConfig,
  ControllerScope,
  controllerActionClaimSchema,
} from '@malm/eval-contracts';
import {
  observationSecretReference as observationConnectionReference,
  readExecutionSecrets as readExecutionConnections,
} from '../../secrets.ts';
import { scopeControllerConnections } from './credential-gates.ts';
import { secretOAuth as connectionOAuth } from '../../../secrets/oauth.ts';
import { withControllerAttempt } from './ownership.ts';
import { controllerActionEligible, withControllerAction } from './actions/ownership.ts';
import {
  secretKeyUnavailable as connectionKeyUnavailable,
  loadSecretCipher as loadConnectionCipher,
  readCredentialsPayload,
} from '../../../secrets/encryption.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { controllerTargetCredentialsSchema } from './credentials.schema.ts';
import { resolveTargetEgress } from './target-egress.ts';

// A token must outlive the trial (runtime adds a 15 s margin). shortcut: no trial timeout
// exists yet, so this reuses the 20 minute preparation default; use the real limit when one does.
const TRIAL_TOKEN_SECONDS = 20 * 60;

export const controllerTargetRedactionValues = (
  credentials: z.infer<typeof controllerTargetCredentialsSchema>,
) => {
  const storeValues = credentials.policy.flatMap(({ reference, vault }) => {
    const value = credentials.environment[reference];
    return vault && value ? [value] : [];
  });
  return [...new Set([...credentials.secrets, ...connectionRedactionValues(storeValues)])];
};

type TargetCredentials = z.infer<typeof controllerTargetCredentialsSchema>;
type ConnectionRow = Awaited<ReturnType<typeof readExecutionConnections>>[number];
type ConfiguredValue = NonNullable<EvalConfig['env']>[string];
type ConnectionReference = Extract<ConfiguredValue, { kind: 'secret' }>;
type ControllerCredentialConfig = Pick<
  ExecutionControllerConfig,
  'CONNECTION_KEYS_FILE' | 'CONTROLLER_REHEARSAL'
>;

/** One trial's or preparation's target credential delivery. */
export type TargetCredentialRequest = {
  pool: Database;
  scope: ControllerScope | z.infer<typeof controllerActionClaimSchema>;
  evaluation: EvalConfig;
  directory: string;
  signal: AbortSignal;
};

type SecretSource = {
  request: TargetCredentialRequest;
  rows: ConnectionRow[];
  values: Map<string, Record<string, string>>;
  observerIds: Set<string | undefined>;
  oauthService: ReturnType<typeof connectionOAuth> | undefined;
};

const readScopedConnections = async (
  client: Transaction,
  { scope, evaluation }: TargetCredentialRequest,
) => {
  await scopeControllerConnections(client, scope.org_id);
  return readExecutionConnections(client, { orgId: scope.org_id, config: evaluation });
};

/** Read the referenced Connections only while the trial or preparation still owns its work. */
const ownedTargetConnections = (request: TargetCredentialRequest) => {
  const { pool, scope } = request;
  if ('trial_id' in scope) {
    return withControllerAttempt(pool, scope, async (client, _attempt, startable) => {
      if (!startable) {
        throw new ApiError(
          409,
          'ATTEMPT_NOT_STARTABLE',
          'Trial ownership or policy prevents credential delivery.',
        );
      }
      return readScopedConnections(client, request);
    });
  }
  return withControllerAction(pool, scope, async (client, row, action) => {
    if (!controllerActionEligible(row, action)) {
      throw new ApiError(
        409,
        'EXECUTION_PREPARATION_DENIED',
        'Preparation cannot start under current policy.',
      );
    }
    return readScopedConnections(client, request);
  });
};

const savedTargetCredentials = (
  existing: TargetCredentials,
  scope: TargetCredentialRequest['scope'],
  hash: string,
) => {
  if (
    existing.config_sha256 !== hash ||
    canonicalJson(toJsonValue(existing.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
  ) {
    throw new Error('Original target credential ownership changed.');
  }
  return { ...existing, secrets: controllerTargetRedactionValues(existing) };
};

const connectionSecretSource = async (
  config: ControllerCredentialConfig,
  request: TargetCredentialRequest,
  { rows, observerIds }: Pick<SecretSource, 'rows' | 'observerIds'>,
): Promise<SecretSource> => {
  const cipher = rows.length ? await loadConnectionCipher(config.CONNECTION_KEYS_FILE) : undefined;
  const values = new Map<string, Record<string, string>>();
  if (rows.length) {
    if (!cipher) {
      throw connectionKeyUnavailable();
    }
    for (const row of rows) {
      values.set(row.id, readCredentialsPayload(cipher, row).values);
    }
  }
  return {
    request,
    rows,
    values,
    observerIds,
    oauthService: cipher ? connectionOAuth(cipher) : undefined,
  };
};

const refreshedOAuth = async (
  request: TargetCredentialRequest,
  service: ReturnType<typeof connectionOAuth>,
  row: ConnectionRow,
) => {
  const { pool, scope } = request;
  const tenant: Parameters<typeof service.runtime>[0] = (work) =>
    pool.transaction(async (tx) => {
      await scopeControllerConnections(tx, scope.org_id);
      return work(tx, { id: scope.org_id });
    });
  try {
    return await service.runtime(tenant, row, TRIAL_TOKEN_SECONDS);
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      (error.code !== 'SECRET_RECONNECT_REQUIRED' && error.code !== 'SECRET_CHANGED')
    ) {
      throw error;
    }
    // A concurrent trial of the same Connection may have rotated the grant first: use its tokens.
    const current = (await pool.transaction((tx) => readScopedConnections(tx, request))).find(
      (item) => item.id === row.id,
    );
    if (!current || current.encrypted_token === row.encrypted_token) {
      throw error;
    }
    return service.runtime(tenant, current, TRIAL_TOKEN_SECONDS);
  }
};

const approvedConnectionReference = (
  name: string,
  value: ConfiguredValue,
  observerIds: Set<string | undefined>,
): ConnectionReference => {
  if (value.kind !== 'secret') {
    throw new Error('Hosted target credentials must use approved secret references.');
  }
  if (isReservedEnvironmentName(name)) {
    throw new Error(
      'Target credentials cannot alias model grants or infrastructure environment names.',
    );
  }
  if (value.id && observerIds.has(value.id)) {
    throw new ApiError(
      409,
      'SECRET_CHANGED',
      'Use a separate secret for target credentials and scenario observation.',
    );
  }
  return value;
};

// Only the MCP header variable may take an OAuth token; every other reference stays static.
const takesOAuthToken = (evaluation: EvalConfig, name: string, row: ConnectionRow) =>
  row.auth.type === 'oauth2' &&
  evaluation.interface.kind === 'mcp-http' &&
  evaluation.interface.auth?.key_env === name;

/**
 * An OAuth Connection supplies its access token, refreshed first when it is
 * too close to expiry; the rotated tokens are stored by the existing refresh.
 * Every other reference must be a static field.
 */
const connectionSecret = async (
  source: SecretSource,
  name: string,
  { row, reference }: { row: ConnectionRow; reference: ConnectionReference },
) => {
  if (!source.oauthService || !takesOAuthToken(source.request.evaluation, name, row)) {
    return row.auth.type === 'static'
      ? { secret: source.values.get(row.id)?.[reference.field], history: [] }
      : undefined;
  }
  const payload = await refreshedOAuth(source.request, source.oauthService, row);
  return { secret: payload.oauth?.access_token, history: payload.history };
};

const targetSecret = async (source: SecretSource, name: string, reference: ConnectionReference) => {
  const row = source.rows.find(
    (item) => item.id === reference.id && item.revision === reference.revision,
  );
  const resolved = row && (await connectionSecret(source, name, { row, reference }));
  if (!row || !resolved?.secret) {
    throw new ApiError(
      409,
      'SECRET_FIELD_UNAVAILABLE',
      'Bind an available static environment field for this trial.',
    );
  }
  return { secret: resolved.secret, history: resolved.history, destinations: row.destinations };
};

const resolveTargetEnvironment = async (
  source: SecretSource,
  configured: [string, ConfiguredValue][],
) => {
  const environment: Record<string, string> = {};
  const secrets: string[] = [];
  const origins = new Set<string>();
  for (const [name, value] of configured) {
    source.request.signal.throwIfAborted();
    const reference = approvedConnectionReference(name, value, source.observerIds);
    const { secret, history, destinations } = await targetSecret(source, name, reference);
    environment[name] = secret;
    secrets.push(...connectionRedactionValues([secret, ...history]));
    for (const origin of destinations) {
      origins.add(origin);
    }
  }
  return { environment, secrets, origins };
};

const addTargetEndpoint = (
  config: ControllerCredentialConfig,
  evaluation: EvalConfig,
  origins: Set<string>,
) => {
  if (evaluation.interface.kind !== 'mcp-http' || config.CONTROLLER_REHEARSAL === '1') {
    return;
  }
  const url = new URL(evaluation.interface.url);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Cloud MCP targets require their public HTTPS endpoint.');
  }
  origins.add(url.origin);
};

/** Resolve only approved target references; credentials and original redaction values stay private. */
export const controllerTargetCredentials = async (
  config: ControllerCredentialConfig,
  request: TargetCredentialRequest,
) => {
  const { scope, evaluation } = request;
  const path = join(request.directory, 'target-credentials.json');
  const hash = canonicalJson(toJsonValue(evaluation)).hash;
  const configured = Object.entries(evaluation.env ?? {}).filter(
    ([name]) => !evaluation.agents.some((agent) => evalAgentCredentialEnv(agent) === name),
  );
  const observerIds = new Set(observationConnectionReference(evaluation).map(({ id }) => id));
  const rows = configured.length ? await ownedTargetConnections(request) : [];
  const existing = await optionalControllerFact(path, controllerTargetCredentialsSchema);
  if (existing) {
    return savedTargetCredentials(existing, scope, hash);
  }
  if (config.CONTROLLER_REHEARSAL === '1' && configured.length) {
    throw new Error('Rehearsal target credentials require their separately approved fixture path.');
  }
  const source = await connectionSecretSource(config, request, { rows, observerIds });
  const { environment, secrets, origins } = await resolveTargetEnvironment(source, configured);
  addTargetEndpoint(config, evaluation, origins);
  const output = controllerTargetCredentialsSchema.parse({
    scope,
    config_sha256: hash,
    environment,
    candidate_env: configured.map(([name]) => name),
    secrets,
    policy: [],
    egress: await resolveTargetEgress(origins),
  });
  await saveControllerFact(path, output);
  return output;
};
