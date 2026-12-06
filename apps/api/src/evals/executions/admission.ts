import {
  connectionMatches,
  connectionReferences,
  observationConnectionMatches,
  observationConnectionReference,
} from '../connections.ts';
import type { Transaction } from '../../database/connection.ts';
import { and, eq } from 'drizzle-orm';
import { connections } from '../database/tables/connections.ts';
import {
  type inputManifestSchema,
  modelRouteForAgent,
  evalAgentCredentialEnv,
  type EvalConfig,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { ApiError, type ApiErrorCode } from '@malm/contracts';

type CredentialBlocker = { code: ApiErrorCode; message: string };

export const requireSupportedProfile = (config: EvalConfig) => {
  const references = connectionReferences(config);
  if (
    config.connection_check ||
    (references.length > 0 &&
      (config.interface.kind !== 'mcp-stdio' ||
        references.some((reference) => reference.file_path !== undefined) ||
        config.agents.some((agent) => {
          const binding = config.env?.[evalAgentCredentialEnv(agent)];
          return binding !== undefined && binding.kind === 'connection';
        })))
  ) {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'Kubernetes Connections support static environment fields for stdio MCP.',
    );
  }
  if (config.source?.kind === 'git-repository') {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'Git checkout preparation is unavailable until its writable storage has an enforced disk limit. Submit a published package or native executable instead.',
    );
  }
  try {
    for (const agent of config.agents) {
      modelRouteForAgent(agent);
    }
  } catch {
    throw new ApiError(
      400,
      'EXECUTION_PROFILE_UNAVAILABLE',
      'Hosted agents require a supported provider and API-key authentication.',
    );
  }
};
export const requireDeclaredSource = (
  config: EvalConfig,
  manifest: z.infer<typeof inputManifestSchema>,
) => {
  const source = config.source;
  if (
    source?.kind === 'local' &&
    !manifest.files.some((file) => file.path === source.path && file.bytes > 0)
  ) {
    throw new ApiError(
      409,
      'EVALUATION_SOURCE_INPUT_MISSING',
      'Upload and seal the declared executable before submitting.',
    );
  }
};

export const executionResourcesFor = (config: EvalConfig, trialCount: number) => {
  const concurrency = Math.min(config.settings.concurrency, trialCount);
  return {
    concurrency,
    cpu_millis: 1000,
    memory_mib: 1792,
    disk_mib: 1024,
    pids: 256,
    timeout_seconds: 0,
    model_calls: 0,
    model_tokens: 0,
  };
};

/** The controller reads its own pinned observer row; refuse an unusable one at submit. */
const observationConnectionBlockers = async (client: Transaction, config: EvalConfig) => {
  const blockers: CredentialBlocker[] = [];
  for (const reference of observationConnectionReference(config)) {
    if (!reference.id || !reference.revision) {
      blockers.push({
        code: 'CONNECTION_REQUIRED',
        message: `Observer connection ${reference.name} is not synchronized. Select it with malm eval setup before execution.`,
      });
      continue;
    }
    const [row] = await client
      .select({
        name: connections.name,
        status: connections.status,
        auth: connections.auth,
        destinations: connections.destinations,
      })
      .from(connections)
      .where(and(eq(connections.id, reference.id), eq(connections.revision, reference.revision)))
      .for('share');
    if (!row || !observationConnectionMatches(row, reference, config)) {
      blockers.push({
        code: 'CONNECTION_CHANGED',
        message: `Observer connection ${reference.name} is missing, changed or inactive, or shares the agent credential. Select a separate active static Connection for https://api.linear.app with malm eval setup.`,
      });
    }
  }
  return blockers;
};

export const executionCredentialReadiness = async (client: Transaction, config: EvalConfig) => {
  const modelReferences = new Set(
    config.agents.map((agent) => {
      const key = evalAgentCredentialEnv(agent);
      const reference = config.env?.[key];
      return reference !== undefined && reference.kind === 'env' ? reference.from_env : key;
    }),
  );
  const references = [
    ...new Set(
      Object.values(config.env ?? {}).flatMap((value) =>
        value.kind === 'env' ? [value.from_env] : [],
      ),
    ),
  ].sort();
  const connected = [];
  const unsupported: CredentialBlocker[] = [];
  for (const reference of connectionReferences(config)) {
    const [row] =
      reference.id && reference.revision
        ? await client
            .select({
              status: connections.status,
              check_status: connections.check_status,
              name: connections.name,
              auth: connections.auth,
              destinations: connections.destinations,
            })
            .from(connections)
            .where(
              and(eq(connections.id, reference.id), eq(connections.revision, reference.revision)),
            )
            .for('share')
        : [];
    const matches = Boolean(row && connectionMatches(row, reference, config));
    if (matches && row?.auth.type !== 'static') {
      unsupported.push({
        code: 'EXECUTION_PROFILE_UNAVAILABLE',
        message: `Connection ${reference.name} uses OAuth. Use a static Connection for Kubernetes.`,
      });
    }
    connected.push({
      reference: reference.name,
      source: 'customer_connection' as const,
      configured: matches,
      enabled:
        matches &&
        row?.status === 'active' &&
        (row.auth.type === 'static' || row.check_status === 'authorized'),
      purpose: 'product-test',
      configured_destination: row?.destinations.join(', ') ?? null,
      destination_authorization: 'not_checked' as const,
      live_access: 'not_checked' as const,
      delivery: 'not_checked' as const,
      connection: {
        name: reference.name,
        version: reference.revision ?? null,
        field: reference.field,
        check_status: row?.check_status ?? 'not_checked',
      },
    });
  }
  const credentials = [
    ...connected,
    ...references.map((reference) => {
      const model = modelReferences.has(reference);
      // A stored credential is a Connection now; a named environment reference
      // has no organization-wide binding record to resolve against.
      return {
        reference,
        source: model ? ('operator_model_gateway' as const) : ('organization_binding' as const),
        configured: model ? null : false,
        enabled: model ? null : false,
        purpose: model ? 'model-provider' : null,
        configured_destination: null,
        destination_authorization: 'not_checked' as const,
        live_access: 'not_checked' as const,
        delivery: 'not_checked' as const,
      };
    }),
  ];
  return {
    credentials,
    blockers: [
      ...unsupported,
      ...(await observationConnectionBlockers(client, config)),
      ...credentialBlockers(credentials),
    ],
  };
};

const credentialBlockers = (
  credentials: {
    source: string;
    configured: boolean | null;
    enabled: boolean | null;
    reference: string;
  }[],
) =>
  credentials
    .filter(
      (item) => item.source !== 'operator_model_gateway' && (!item.configured || !item.enabled),
    )
    .map((item): CredentialBlocker => ({
      code:
        item.source === 'customer_connection'
          ? 'CONNECTION_NOT_READY'
          : 'CONNECTION_REFERENCE_UNAVAILABLE',
      message:
        item.source === 'customer_connection'
          ? `Connection ${item.reference} is missing, changed, disabled or unauthorized. Select and authorize the intended connection with malm eval setup; no execution was submitted.`
          : `Required reference ${item.reference} is not a Connection. Add it as a Connection with malm connections add, or use a Connection reference.`,
    }));
