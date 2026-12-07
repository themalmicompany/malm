import { lookup } from 'node:dns/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { Database } from '../../../database/connection.ts';
import {
  ApiError,
  canonicalJson,
  connectionRedactionValues,
  isReservedEnvironmentName,
  toJsonValue,
} from '@malm/contracts';
import { egressHostname, evalAgentCredentialEnv } from '@malm/eval-contracts';
import type {
  EvalConfig,
  ControllerScope,
  controllerActionClaimSchema,
} from '@malm/eval-contracts';
import { observationConnectionReference, readExecutionConnections } from '../../connections.ts';
import { scopeControllerConnections } from './credential-gates.ts';
import { connectionOAuth } from '../../../connections/oauth.ts';
import { withControllerAttempt } from './ownership.ts';
import { withControllerAction } from './actions/ownership.ts';
import {
  connectionKeyUnavailable,
  loadConnectionCipher,
  readCredentialsPayload,
} from '../../../connections/encryption.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { controllerTargetCredentialsSchema } from './credentials.schema.ts';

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

/**
 * Resolve each allowlisted origin once on the controller and pin the pod's
 * resolution of its hostname to those peers. IP literals and names the pod
 * cannot pin keep their egress rule without a pin.
 */
export const resolveTargetEgress = async (
  origins: Iterable<string>,
): Promise<NonNullable<z.infer<typeof controllerTargetCredentialsSchema>['egress']>> => {
  const egress: NonNullable<z.infer<typeof controllerTargetCredentialsSchema>['egress']> = [];
  for (const origin of origins) {
    const url = new URL(origin);
    const resolved = await lookup(url.hostname, { family: 4, all: true });
    if (!resolved.length || resolved.length > 16) {
      throw new Error('Target endpoint has no bounded public IPv4 route.');
    }
    const host = egressHostname.safeParse(url.hostname).data;
    for (const { address } of resolved) {
      const port = Number(url.port || 443);
      let peer = egress.find((item) => item.address === address && item.port === port);
      if (!peer) {
        peer = { address, port };
        egress.push(peer);
      }
      if (host && !peer.hosts?.includes(host)) {
        peer.hosts = [...(peer.hosts ?? []), host].sort();
      }
    }
  }
  return egress.sort(
    (left, right) => left.address.localeCompare(right.address) || left.port - right.port,
  );
};

/** Resolve only approved target references; credentials and original redaction values stay private. */
export const controllerTargetCredentials = async (
  config: Pick<ExecutionControllerConfig, 'CONNECTION_KEYS_FILE' | 'CONTROLLER_REHEARSAL'>,
  pool: Database,
  scope: ControllerScope | z.infer<typeof controllerActionClaimSchema>,
  evaluation: EvalConfig,
  directory: string,
  signal: AbortSignal,
) => {
  const path = join(directory, 'target-credentials.json');
  const hash = canonicalJson(toJsonValue(evaluation)).hash;
  const configured = Object.entries(evaluation.env ?? {}).filter(
    ([name]) => !evaluation.agents.some((agent) => evalAgentCredentialEnv(agent) === name),
  );
  const observerIds = new Set(observationConnectionReference(evaluation).map(({ id }) => id));
  const rows = configured.length
    ? 'trial_id' in scope
      ? await withControllerAttempt(pool, scope, async (client, _attempt, startable) => {
          if (!startable) {
            throw new ApiError(
              409,
              'ATTEMPT_NOT_STARTABLE',
              'Trial ownership or policy prevents credential delivery.',
            );
          }
          await scopeControllerConnections(client, scope.org_id);
          return readExecutionConnections(client, scope.org_id, evaluation);
        })
      : await withControllerAction(pool, scope, async (client, _row, _action, eligible) => {
          if (!eligible) {
            throw new ApiError(
              409,
              'EXECUTION_PREPARATION_DENIED',
              'Preparation cannot start under current policy.',
            );
          }
          await scopeControllerConnections(client, scope.org_id);
          return readExecutionConnections(client, scope.org_id, evaluation);
        })
    : [];
  const existing = await optionalControllerFact(path, controllerTargetCredentialsSchema);
  if (existing) {
    if (
      existing.config_sha256 !== hash ||
      canonicalJson(toJsonValue(existing.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
    ) {
      throw new Error('Original target credential ownership changed.');
    }
    return { ...existing, secrets: controllerTargetRedactionValues(existing) };
  }
  if (config.CONTROLLER_REHEARSAL === '1' && configured.length) {
    throw new Error('Rehearsal target credentials require their separately approved fixture path.');
  }
  const cipher = rows.length ? await loadConnectionCipher(config.CONNECTION_KEYS_FILE) : undefined;
  const environment: Record<string, string> = {},
    candidateNames: string[] = [],
    secrets: string[] = [],
    policy: z.infer<typeof controllerTargetCredentialsSchema>['policy'] = [];
  const origins = new Set<string>();
  const values = new Map<string, Record<string, string>>();
  if (rows.length) {
    if (!cipher) {
      throw connectionKeyUnavailable();
    }
    for (const row of rows) {
      values.set(row.id, readCredentialsPayload(cipher, row).values);
    }
  }
  const oauthService = cipher ? connectionOAuth(cipher) : undefined;
  const refreshedOAuth = async (
    service: ReturnType<typeof connectionOAuth>,
    row: (typeof rows)[number],
  ) => {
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
        (error.code !== 'CONNECTION_RECONNECT_REQUIRED' && error.code !== 'CONNECTION_CHANGED')
      ) {
        throw error;
      }
      // A concurrent trial of the same Connection may have rotated the grant first: use its tokens.
      const current = (
        await pool.transaction(async (tx) => {
          await scopeControllerConnections(tx, scope.org_id);
          return readExecutionConnections(tx, scope.org_id, evaluation);
        })
      ).find((item) => item.id === row.id);
      if (!current || current.encrypted_token === row.encrypted_token) {
        throw error;
      }
      return service.runtime(tenant, current, TRIAL_TOKEN_SECONDS);
    }
  };
  for (const [name, value] of configured) {
    signal.throwIfAborted();
    if (value.kind !== 'connection') {
      throw new Error('Hosted target credentials must use approved connection references.');
    }
    candidateNames.push(name);
    if (isReservedEnvironmentName(name)) {
      throw new Error(
        'Target credentials cannot alias model grants or infrastructure environment names.',
      );
    }
    if (value.id && observerIds.has(value.id)) {
      throw new ApiError(
        409,
        'CONNECTION_CHANGED',
        'Use a separate Connection for target credentials and scenario observation.',
      );
    }
    const row = rows.find((item) => item.id === value.id && item.revision === value.revision);
    // An OAuth Connection supplies its access token, refreshed first when it is
    // too close to expiry; the rotated tokens are stored by the existing refresh.
    const oauthPayload =
      row?.auth.type === 'oauth2' &&
      evaluation.interface.kind === 'mcp-http' &&
      evaluation.interface.auth?.key_env === name &&
      oauthService
        ? await refreshedOAuth(oauthService, row)
        : undefined;
    const secret = oauthPayload
      ? oauthPayload.oauth?.access_token
      : row && values.get(row.id)?.[value.field];
    // Only the MCP header variable may take an OAuth token; every other reference stays static.
    if (!row || (row.auth.type !== 'static' && !oauthPayload) || !secret) {
      throw new ApiError(
        409,
        'CONNECTION_FIELD_UNAVAILABLE',
        'Bind an available static environment field for this trial.',
      );
    }
    environment[name] = secret;
    secrets.push(...connectionRedactionValues([secret, ...(oauthPayload?.history ?? [])]));
    for (const origin of row.destinations) {
      origins.add(origin);
    }
  }
  if (evaluation.interface.kind === 'mcp-http' && config.CONTROLLER_REHEARSAL !== '1') {
    const url = new URL(evaluation.interface.url);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Cloud MCP targets require their public HTTPS endpoint.');
    }
    origins.add(url.origin);
  }
  const egress = await resolveTargetEgress(origins);
  const output = controllerTargetCredentialsSchema.parse({
    scope,
    config_sha256: hash,
    environment,
    candidate_env: candidateNames,
    secrets,
    policy,
    egress,
  });
  await saveControllerFact(path, output);
  return output;
};
