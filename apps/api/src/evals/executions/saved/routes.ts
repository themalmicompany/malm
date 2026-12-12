import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  savedRequestHash,
  executionGradeRequestSchema,
  executionRenderRequestSchema,
} from '@malm/eval-contracts';
import type { evaluationRoutes } from '../../definitions/routes.ts';
import type { createObjectStore } from '@malm/object-storage';
import { executionOnlyParamsSchema, readExecutionEvaluationId } from '../records.ts';
import { orgParamsSchema } from '../../../request-handling/request.schema.ts';
import { ApiError } from '@malm/contracts';
import type { z } from 'zod';
import { requestTransferSignal } from '../../transfer.ts';
import { readSavedReplay } from './admission.ts';
import {
  readControllerExecutionResultRow,
  readControllerExecutionCheckpoint,
} from '../../results/controller-execution.ts';
import { admitControllerRerun } from '../controller/actions/rerun.ts';
import { admitControllerSavedAction } from '../controller/actions/admission.ts';
import { readControllerJudgeSource, checkControllerJudgeSource } from '../judging/controller.ts';

type SavedActionRoutes = {
  withTenant: Parameters<typeof evaluationRoutes>[1];
  store: ReturnType<typeof createObjectStore>;
  bucket: string;
  traceparent?: (request: FastifyRequest) => string | undefined;
};

/** One admitted request: its action, parsed body and replay hash. */
type SavedActionAdmission = {
  action: Parameters<typeof savedRequestHash>[0];
  request: FastifyRequest;
  reply: FastifyReply;
  params: { orgId: string; evaluationId: string; executionId: string };
  body: z.infer<typeof executionGradeRequestSchema | typeof executionRenderRequestSchema>;
  hash: string;
};

const readReviewSources = (
  { withTenant }: SavedActionRoutes,
  { request, params, body }: SavedActionAdmission,
) =>
  withTenant(request, async (client, org) => {
    const sources = [];
    for (const trial of body.trials) {
      sources.push(
        await readControllerJudgeSource(
          client,
          { org_id: org.id, evaluation_id: params.evaluationId, execution_id: params.executionId },
          trial,
        ),
      );
    }
    return sources;
  });

/** Storage checks run under the request's transfer signal, outside tenant transactions. */
const checkSavedActionSources = async (
  routes: SavedActionRoutes,
  admission: SavedActionAdmission,
  row: NonNullable<Awaited<ReturnType<typeof readControllerExecutionResultRow>>>,
) => {
  const { store, bucket } = routes;
  const transfer = requestTransferSignal(admission.request, admission.reply);
  try {
    await readControllerExecutionCheckpoint(store, bucket, row, transfer.signal);
    if (admission.action === 'judge') {
      const sources = await readReviewSources(routes, admission);
      for (const source of sources) {
        await checkControllerJudgeSource(source, { store, bucket }, transfer.signal);
      }
    }
  } finally {
    transfer.close();
  }
};

const admitSavedAction = (
  { withTenant, traceparent }: SavedActionRoutes,
  { action, request, params, body, hash }: SavedActionAdmission,
) =>
  withTenant(request, (client, org, actor) =>
    action === 'rerun'
      ? admitControllerRerun(
          client,
          org.id,
          params.evaluationId,
          params.executionId,
          body,
          hash,
          actor,
          traceparent?.(request),
        )
      : admitControllerSavedAction(
          action,
          client,
          org.id,
          params.evaluationId,
          params.executionId,
          body,
          hash,
          actor,
          traceparent?.(request),
        ),
  );

export const savedActionRoutes = (
  api: FastifyInstance,
  withTenant: SavedActionRoutes['withTenant'],
  options: Omit<SavedActionRoutes, 'withTenant'>,
) => {
  const routes = { withTenant, ...options };
  for (const [action, segment] of [
    ['grade', 'grade'],
    ['rerun', 'rerun'],
    ['render', 'render'],
    ['judge', 'review'],
  ] as const) {
    api.post(
      `/v1/orgs/:orgId/executions/:executionId/${segment}`,
      { config: { access: 'organization' } },
      async (request, reply) => {
        const orgId = orgParamsSchema.parse(request.params).orgId;
        const executionId = executionOnlyParamsSchema.parse(request.params).executionId;
        const evaluationId = await withTenant(request, (client, org) =>
          readExecutionEvaluationId(client, org.id, executionId),
        );
        const params = { orgId, evaluationId, executionId };
        const body = (
          action === 'render' ? executionRenderRequestSchema : executionGradeRequestSchema
        ).parse(request.body);
        const hash = savedRequestHash(action, params, body);
        let execution = await withTenant(request, (client, org) =>
          readSavedReplay(
            action,
            client,
            org.id,
            params.evaluationId,
            params.executionId,
            body.request_id,
            hash,
          ),
        );
        if (!execution) {
          const row = await withTenant(request, (client, org) =>
            readControllerExecutionResultRow(
              client,
              org.id,
              params.evaluationId,
              params.executionId,
              body.baseline_sha256,
            ),
          );
          if (!row || row.head.action_revision !== body.expected_revision) {
            throw new ApiError(
              409,
              action === 'rerun' ? 'EXECUTION_RERUN_BASELINE_STALE' : 'EXECUTION_BASELINE_STALE',
              'Use the current acknowledged parent checkpoint.',
            );
          }
          const admission = { action, request, reply, params, body, hash };
          await checkSavedActionSources(routes, admission, row);
          execution = await admitSavedAction(routes, admission);
          reply.code(202);
        }
        return execution;
      },
    );
  }
};
