import { ApiError } from '@malm/contracts';
import { sql } from 'drizzle-orm';
import { inputManifestSchema, inputPlanRequestSchema } from '@malm/eval-contracts';
import { evaluationParamsSchema } from '../definitions/definitions.schema.ts';
import { reserveTransfer } from './input-allocation.ts';
import {
  evaluationRevisionRowSchema,
  inputDownloadParamsSchema,
  inputParentParamsSchema,
  uploadResourceArtifactParamsSchema,
  uploadResourceParamsSchema,
} from './inputs.schema.ts';
import { sealInputs } from './seal-inputs.ts';
import {
  commitInputManifest,
  createInputPlan,
  finishInputUpload,
  readUploadPlan,
  requireCompleteInputPlan,
  readCurrentInputs,
  reserveInputUpload,
} from './service.ts';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { createObjectStore } from '@malm/object-storage';
import type { evaluationRoutes } from '../definitions/routes.ts';
import { requestTransferSignal } from '../transfer.ts';
import { orgParamsSchema } from '../../request-handling/request.schema.ts';

type WithTenant = Parameters<typeof evaluationRoutes>[1];
type InputRoutes = {
  api: FastifyInstance;
  withTenant: WithTenant;
  store: ReturnType<typeof createObjectStore>;
  bucket: string;
};

const uploadsRoot = '/v1/orgs/:orgId/uploads/:uploadId';
const evaluationRoot = '/v1/orgs/:orgId/evaluations/:evaluationId';
const prefix = (org: string, evaluation: string, plan: string) =>
  `orgs/${org}/evaluations/${evaluation}/inputs/${plan}`;

const uploadScope = async (
  withTenant: WithTenant,
  request: Parameters<WithTenant>[0],
  uploadId: string,
) => {
  const orgId = orgParamsSchema.parse(request.params).orgId;
  return withTenant(request, async (client, org) => {
    const { evaluationId, plan } = await readUploadPlan(client, org, uploadId);
    return { orgId, uploadId, evaluationId, plan };
  });
};

const planRoutes = ({ api, withTenant }: InputRoutes) => {
  api.get(`${evaluationRoot}/inputs`, { config: { access: 'organization' } }, async (request) =>
    withTenant(request, (client, org) =>
      readCurrentInputs(client, org, {
        evaluationId: inputParentParamsSchema.parse(request.params).evaluationId,
      }),
    ),
  );
  // No bodyLimit override: Fastify's 1 MiB default is the public JSON transport limit for
  // this request. The stored input manifest is a separate artifact with its own 256 KiB cap
  // in `sealInputs` (`putJson` with `maxBytes: 262144`); a plan body under 1 MiB is not guaranteed to
  // fit that manifest.
  api.post(
    `${evaluationRoot}/uploads`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const body = inputPlanRequestSchema.parse(request.body);
      const { evaluationId } = evaluationParamsSchema.parse(request.params);
      const plan = await withTenant(request, (client, org) =>
        createInputPlan(client, org, { evaluationId, body }),
      );
      reply.code(201);
      return plan;
    },
  );
  api.get(uploadsRoot, { config: { access: 'organization' } }, async (request) => {
    const { uploadId } = uploadResourceParamsSchema.parse(request.params);
    const scope = await uploadScope(withTenant, request, uploadId);
    return scope.plan;
  });
};

const uploadFileRoute = ({ api, withTenant, store, bucket }: InputRoutes) => {
  api.put(
    `${uploadsRoot}/files/:index`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const parsed = uploadResourceArtifactParamsSchema.parse(request.params);
      if (!(request.body instanceof Readable)) {
        throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send application/octet-stream.');
      }
      const scope = await uploadScope(withTenant, request, parsed.uploadId);
      const params = {
        orgId: scope.orgId,
        evaluationId: scope.evaluationId,
        planId: scope.uploadId,
        index: parsed.index,
      };
      const transfer = `${String(Date.now() + 180000)}~${randomUUID()}`;
      const file = await withTenant(request, (client, org) =>
        reserveInputUpload(client, org, { params, transfer }),
      );
      let complete = false;
      const cancelled = requestTransferSignal(request, reply);
      try {
        await store.writeStaging(
          {
            bucket,
            key: `${prefix(params.orgId, params.evaluationId, params.planId)}/staging/${String(params.index)}`,
            ...file,
          },
          request.body,
          cancelled.signal,
        );
        complete = true;
        return { uploaded: params.index, sha256: file.sha256 };
      } finally {
        cancelled.close();
        await withTenant(request, (client, org) =>
          finishInputUpload(client, org, { params, transfer, complete }),
        );
      }
    },
  );
};

const completeUploadRoute = ({ api, withTenant, store, bucket }: InputRoutes) => {
  api.post(
    `${uploadsRoot}/complete`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const { uploadId } = uploadResourceParamsSchema.parse(request.params);
      const scope = await uploadScope(withTenant, request, uploadId);
      const params = {
        orgId: scope.orgId,
        evaluationId: scope.evaluationId,
        planId: scope.uploadId,
      };
      const row = await withTenant(request, (client, org) =>
        readUploadPlan(client, org, params.planId),
      );
      const plan = row.plan;
      if (plan.state === 'sealed') {
        const current = await withTenant(request, (client, org) =>
          readCurrentInputs(client, org, { evaluationId: params.evaluationId }),
        );
        return current;
      }
      requireCompleteInputPlan(plan);
      const evaluationRevision = await withTenant(request, async (client, org) => {
        const result = await client.execute(
          // A sealed plan must belong to the evaluation's current revision.
          sql`SELECT revision FROM malm.evaluations WHERE org_id=${org.id}::uuid AND id=${params.evaluationId}::uuid`,
        );
        return evaluationRevisionRowSchema.parse(result.rows[0]).revision;
      });
      if (plan.revision !== evaluationRevision || Date.parse(plan.expires_at) <= Date.now()) {
        throw new ApiError(
          409,
          'EVALUATION_INPUTS_INCOMPLETE',
          'Inputs are incomplete, active or stale.',
        );
      }
      const transfer = `${String(Date.now() + 180000)}~${randomUUID()}`;
      await withTenant(request, async (client, org) =>
        reserveTransfer(
          client,
          org.id,
          params.planId,
          262144 + plan.files.reduce((sum, file) => sum + file.bytes, 0),
          transfer,
          plan.files.length * 3 + 2,
        ),
      );
      const cancelled = requestTransferSignal(request, reply);
      try {
        const reference = await sealInputs({
          store,
          bucket,
          orgId: params.orgId,
          evaluationId: params.evaluationId,
          plan,
          signal: cancelled.signal,
        });
        return await withTenant(request, (client, org) =>
          commitInputManifest(client, org, { params, plan, reference, transfer }),
        );
      } finally {
        cancelled.close();
      }
    },
  );
};

const downloadInputRoute = ({ api, withTenant, store, bucket }: InputRoutes) => {
  api.get(
    `${evaluationRoot}/inputs/files/:index`,
    { config: { access: 'organization' } },
    async (request, reply) => {
      const params = inputDownloadParamsSchema.parse(request.params);
      const row = await withTenant(request, (client, org) =>
        readCurrentInputs(client, org, { evaluationId: params.evaluationId }),
      );
      const ref = row;
      await store.verify({ bucket, ...ref });
      const manifest = await store.readJson({ bucket, key: ref.key }, inputManifestSchema);
      const file = manifest.files[params.index];
      if (
        manifest.org_id !== params.orgId ||
        manifest.evaluation_id !== params.evaluationId ||
        !file
      ) {
        throw new ApiError(404, 'NOT_FOUND', 'File not found.');
      }
      reply
        .type('application/octet-stream')
        .header('Content-Length', file.bytes)
        .header('X-Content-SHA256', file.sha256);
      return reply.send(await store.readVerified({ bucket, ...file }));
    },
  );
};

export const inputRoutes = (
  api: FastifyInstance,
  withTenant: WithTenant,
  storage: { store: InputRoutes['store']; bucket: string },
) => {
  const routes = { api, withTenant, ...storage };
  api.addContentTypeParser('application/octet-stream', (_request, payload, done) => {
    done(null, payload);
  });
  planRoutes(routes);
  uploadFileRoute(routes);
  completeUploadRoute(routes);
  downloadInputRoute(routes);
};
