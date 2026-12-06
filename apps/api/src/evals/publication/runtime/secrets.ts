import {
  connectionRedactionValues,
  canonicalJson,
  toJsonValue,
  parseJson,
  sha256,
  ApiError,
} from '@malm/contracts';
import { connectionReferences, readExecutionConnections } from '../../connections.ts';
import { readCredentialsPayload } from '../../../connections/encryption.ts';
import type { ConnectionCipher } from '../../../connections/encryption.ts';

import { sql } from 'drizzle-orm';
import type { Database } from '../../../database/connection.ts';
import { runRecordSchema, workerCaptureManifestSchema } from '@malm/eval-contracts';
import type { publicationRoutes } from '../routes.ts';
import type { createObjectStore } from '@malm/object-storage';
import { publicationVaultStatusSchema } from './runtime.schema.ts';
import { readPublicationBytes } from '../content.ts';

/**
 * Redaction values for one publication: a published execution's own frozen
 * connections are the only approved credentials, pinned by the reference the
 * config already froze. There is no organization-wide binding record.
 *
 * The connections are read through a tenant connection (`malm_api`), not the
 * publisher's operator role: the operator scans publications but holds no
 * grant or tenant policy on connection rows.
 */
export const publicationSecretResolver =
  (
    tenant: Database,
    store: ReturnType<typeof createObjectStore>,
    bucket: string,
    connections?: ConnectionCipher,
  ): NonNullable<Parameters<typeof publicationRoutes>[5]['resolveSecrets']> =>
  async (orgId, evaluationId, executionId, source) => {
    const unavailable = () =>
      new ApiError(
        409,
        'PUBLICATION_CONNECTIONS_UNAVAILABLE',
        'Original publication credential checks are unavailable.',
        {
          hint: 'Restore access to the original approved credential version in the Malm store, or use evidence with verified temporary-credential provenance. Then retry publication of the existing evaluation.',
        },
      );
    const values: string[] = [];
    if (executionId) {
      if (!source) {
        throw unavailable();
      }
      const manifest = workerCaptureManifestSchema.parse(
        parseJson((await readPublicationBytes(store, bucket, source)).toString('utf8')),
      );
      const prefix = `orgs/${orgId}/evaluations/${evaluationId}/executions/${executionId}`;
      if (
        manifest.org_id !== orgId ||
        manifest.evaluation_id !== evaluationId ||
        manifest.execution_id !== executionId ||
        !('redaction_checked' in manifest) ||
        manifest.redaction_checked !== true ||
        source.key !==
          `${prefix}/checkpoints/${canonicalJson(toJsonValue(manifest)).hash}/manifest.json`
      ) {
        throw unavailable();
      }
      const file = manifest.files.find((file) => file.path === 'execution.json');
      if (!file) {
        throw unavailable();
      }
      const record = runRecordSchema.parse(
        parseJson(
          (
            await readPublicationBytes(store, bucket, {
              key: `${prefix}/objects/${file.sha256}`,
              bytes: file.bytes,
              sha256: file.sha256,
            })
          ).toString('utf8'),
        ),
      );
      const connected = connectionReferences(record.config).length
        ? await tenant.transaction(async (client) => {
            await client.execute(sql`SELECT set_config('malm.org_id', ${orgId}, true)`);
            return readExecutionConnections(client, orgId, record.config, 'redaction');
          })
        : [];
      if (connected.length && !connections) {
        throw unavailable();
      }
      for (const row of connected) {
        if (connections) {
          const payload = readCredentialsPayload(connections, row);
          for (const ref of connectionReferences(record.config)) {
            if (ref.id === row.id) {
              const value =
                row.auth.type === 'oauth2'
                  ? payload.oauth?.access_token
                  : payload.values[ref.field];
              if (!value) {
                throw unavailable();
              }
              values.push(...connectionRedactionValues([value]));
            }
          }
          values.push(...payload.history);
        }
      }
      if (
        record.execution_id !== executionId ||
        record.evaluation_id !== evaluationId ||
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
    }
    return values;
  };

export const requirePublicationVault = async (operator: Database, store: boolean) => {
  // Any live connection may pin a credential that a published report must redact.
  // The publisher cannot read connection rows across organizations, so one
  // aggregate answers whether the connection key is needed.
  const result = await operator.execute(
    sql`SELECT malm.publication_connections_present() AS store_required`,
  );
  const required = publicationVaultStatusSchema.parse(result.rows[0]);
  if (required.store_required && !store) {
    throw new Error(
      'Publisher credentials required: provide the Connection key file before starting services while active Connections exist.',
    );
  }
};
