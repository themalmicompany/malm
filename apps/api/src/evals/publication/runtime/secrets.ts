import {
  connectionRedactionValues,
  canonicalJson,
  toJsonValue,
  parseJson,
  sha256,
  ApiError,
} from '@malm/contracts';
import { secretReferences, readExecutionSecrets } from '../../secrets.ts';
import { readCredentialsPayload } from '../../../secrets/encryption.ts';
import type { SecretCipher } from '../../../secrets/encryption.ts';

import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from '../../../database/connection.ts';
import { runRecordSchema, workerCaptureManifestSchema } from '@malm/eval-contracts';
import type { publicationRoutes } from '../routes.ts';
import type { createObjectStore } from '@malm/object-storage';
import { publicationVaultStatusSchema } from './runtime.schema.ts';
import { readPublicationBytes } from '../content.ts';

type ResolvePublicationSecrets = NonNullable<
  Parameters<typeof publicationRoutes>[2]['resolveSecrets']
>;
type SecretScope = Parameters<ResolvePublicationSecrets>[0];
type ExecutionScope = SecretScope & {
  executionId: string;
  source: NonNullable<SecretScope['source']>;
};
type SecretSources = {
  tenant: Database;
  store: ReturnType<typeof createObjectStore>;
  bucket: string;
  secrets?: SecretCipher;
};
type ExecutionRecord = z.infer<typeof runRecordSchema>;
type CaptureManifest = z.infer<typeof workerCaptureManifestSchema>;

const unavailable = () =>
  new ApiError(
    409,
    'PUBLICATION_SECRETS_UNAVAILABLE',
    'Original publication credential checks are unavailable.',
    {
      hint: 'Restore access to the original approved credential version in the Malm store, or use evidence with verified temporary-credential provenance. Then retry publication of the existing evaluation.',
    },
  );

const executionPrefix = (scope: ExecutionScope) =>
  `orgs/${scope.orgId}/evaluations/${scope.evaluationId}/executions/${scope.executionId}`;

/** The execution's checkpoint, bound to this organization, evaluation and execution. */
const readCheckedManifest = async (sources: SecretSources, scope: ExecutionScope) => {
  const { source } = scope;
  const manifest = workerCaptureManifestSchema.parse(
    parseJson(
      (await readPublicationBytes(sources.store, { bucket: sources.bucket, ...source })).toString(
        'utf8',
      ),
    ),
  );
  if (
    manifest.org_id !== scope.orgId ||
    manifest.evaluation_id !== scope.evaluationId ||
    manifest.execution_id !== scope.executionId ||
    !('redaction_checked' in manifest) ||
    manifest.redaction_checked !== true ||
    source.key !==
      `${executionPrefix(scope)}/checkpoints/${canonicalJson(toJsonValue(manifest)).hash}/manifest.json`
  ) {
    throw unavailable();
  }
  return manifest;
};

const readExecutionRecord = async (
  sources: SecretSources,
  scope: ExecutionScope,
  manifest: CaptureManifest,
) => {
  const file = manifest.files.find((file) => file.path === 'execution.json');
  if (!file) {
    throw unavailable();
  }
  return runRecordSchema.parse(
    parseJson(
      (
        await readPublicationBytes(sources.store, {
          bucket: sources.bucket,
          key: `${executionPrefix(scope)}/objects/${file.sha256}`,
          bytes: file.bytes,
          sha256: file.sha256,
        })
      ).toString('utf8'),
    ),
  );
};

type CheckedManifest = Awaited<ReturnType<typeof readCheckedManifest>>;
type SecretRow = Awaited<ReturnType<typeof readExecutionSecrets>>[number];

/** The values the record's frozen references select from one decrypted secret. */
const referencedValues = (secrets: SecretCipher, row: SecretRow, record: ExecutionRecord) => {
  const values: string[] = [];
  const payload = readCredentialsPayload(secrets, row);
  for (const ref of secretReferences(record.config)) {
    if (ref.id === row.id) {
      const value =
        row.auth.type === 'oauth2' ? payload.oauth?.access_token : payload.values[ref.field];
      if (!value) {
        throw unavailable();
      }
      values.push(...connectionRedactionValues([value]));
    }
  }
  values.push(...payload.history);
  return values;
};

/** Redaction values from the execution's own frozen secrets, read through the tenant. */
const frozenSecretValues = async (
  sources: SecretSources,
  scope: ExecutionScope,
  record: ExecutionRecord,
) => {
  const connected = secretReferences(record.config).length
    ? await sources.tenant.transaction(async (client) => {
        await client.execute(sql`SELECT set_config('malm.org_id', ${scope.orgId}, true)`);
        return readExecutionSecrets(client, {
          orgId: scope.orgId,
          config: record.config,
          purpose: 'redaction',
        });
      })
    : [];
  const { secrets } = sources;
  if (!connected.length) {
    return [];
  }
  if (!secrets) {
    throw unavailable();
  }
  return connected.flatMap((row) => referencedValues(secrets, row, record));
};

/** Every redaction fingerprint the record carries is the checkpoint's own or one of `values`. */
const checkRecordProvenance = (
  scope: ExecutionScope,
  evidence: { manifest: CheckedManifest; record: ExecutionRecord },
  values: string[],
) => {
  const { manifest, record } = evidence;
  if (
    record.execution_id !== scope.executionId ||
    record.evaluation_id !== scope.evaluationId ||
    canonicalJson(toJsonValue(record.config)).hash !== manifest.config_sha256 ||
    !record.redaction_sha256 ||
    (manifest.ephemeral_redaction_sha256 ?? []).some(
      (hash) => !record.redaction_sha256?.includes(hash),
    ) ||
    record.redaction_sha256.some(
      (hash) =>
        !manifest.ephemeral_redaction_sha256?.includes(hash) &&
        !values.some((value) => sha256(Buffer.from(value)) === hash),
    )
  ) {
    throw unavailable();
  }
};

/**
 * Redaction values for one publication: a published execution's own frozen
 * secrets are the only approved credentials, pinned by the reference the
 * config already froze. There is no organization-wide binding record.
 *
 * The secrets are read through a tenant connection (`malm_api`), not the
 * publisher's operator role: the operator scans publications but holds no
 * grant or tenant policy on secret rows.
 */
export const publicationSecretResolver =
  (sources: SecretSources): ResolvePublicationSecrets =>
  async (scope) => {
    const { executionId, source } = scope;
    if (!executionId) {
      return [];
    }
    if (!source) {
      throw unavailable();
    }
    const execution = { ...scope, executionId, source };
    const manifest = await readCheckedManifest(sources, execution);
    const record = await readExecutionRecord(sources, execution, manifest);
    const values = await frozenSecretValues(sources, execution, record);
    checkRecordProvenance(execution, { manifest, record }, values);
    return values;
  };

export const requirePublicationVault = async (operator: Database, store: boolean) => {
  // Any live secret may pin a credential that a published report must redact.
  // The publisher cannot read secret rows across organizations, so one
  // aggregate answers whether the secret key is needed.
  const result = await operator.execute(
    sql`SELECT malm.publication_secrets_present() AS store_required`,
  );
  const required = publicationVaultStatusSchema.parse(result.rows[0]);
  if (required.store_required && !store) {
    throw new Error(
      'Publisher credentials required: provide the Secret key file before starting services while active Secrets exist.',
    );
  }
};
