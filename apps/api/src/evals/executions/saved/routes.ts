import type { FastifyInstance, FastifyRequest } from 'fastify';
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
import { requestTransferSignal } from '../../transfer.ts';
import { readSavedReplay } from './admission.ts';
import {
  readControllerExecutionResultRow,
  readControllerExecutionCheckpoint,
} from '../../results/controller-execution.ts';
import { admitControllerRerun } from '../controller/actions/rerun.ts';
import { admitControllerSavedAction } from '../controller/actions/admission.ts';
import { readControllerJudgeSource, checkControllerJudgeSource } from '../judging/controller.ts';

export const savedActionRoutes = (
  api: FastifyInstance,
  withTenant: Parameters<typeof evaluationRoutes>[1],
  store: ReturnType<typeof createObjectStore>,
  bucket: string,
  traceparent?: (request: FastifyRequest) => string | undefined,
) => {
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
          const transfer = requestTransferSignal(request, reply);
          try {
            await readControllerExecutionCheckpoint(store, bucket, row, transfer.signal);
            if (action === 'judge') {
              const sources = await withTenant(request, async (client, org) => {
                const sources = [];
                for (const trial of body.trials) {
                  sources.push(
                    await readControllerJudgeSource(
                      client,
                      org.id,
                      params.evaluationId,
                      params.executionId,
                      trial,
                    ),
                  );
                }
                return sources;
              });
              for (const source of sources) {
                await checkControllerJudgeSource(source, store, bucket, transfer.signal);
              }
            }
          } finally {
            transfer.close();
          }
          execution = await withTenant(request, (client, org, actor) =>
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
          reply.code(202);
        }
        return execution;
      },
    );
  }
};
