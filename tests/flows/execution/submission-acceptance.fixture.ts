import { expect, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import {
  canonicalJson,
  jsonObjectSchema,
  parseJson,
  toJsonValue,
  traceparentSchema,
} from '@malm/contracts';
import {
  executionResourcesSchema,
  sealTrialSelection,
  trialSelectionBatch,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { attempts } from '../../../apps/api/src/evals/database/tables/attempts.ts';
import { executionRowSchema } from '../../../apps/api/src/evals/executions/records.schema.ts';
import { executionRowProjection } from '../../../apps/api/src/evals/executions/records.ts';
import { executionResourcesFor } from '../../../apps/api/src/evals/executions/admission.ts';
import {
  materializeControllerExecution,
  pendingControllerMaterializations,
} from '../../../apps/api/src/evals/executions/controller/materialization.ts';
import { submissionReceiptSchema } from '../../../apps/cli/src/api-client/evals/submission/submission.schema.ts';
import { config, evaluation, org, reference, type SubmissionServer } from './submission.fixture.ts';

/** Registers the accepted-submission tests, which run in order, and returns the accepted receipt. */
export const acceptedSubmissionTests = (server: SubmissionServer) => {
  const { cli, writeReceipt } = server;

  // These three steps run in order and share the one accepted submission.
  let first:
    | {
        output: z.infer<typeof jsonObjectSchema>;
        receipt: z.infer<typeof submissionReceiptSchema>;
        receiptPath: string;
        executionId: string;
        selectedTrial: string;
      }
    | undefined;

  test('the CLI submission is accepted with a receipt and a frozen selection', async () => {
    const { admin, origin, directory } = server;
    const submitted = await cli(['eval', 'execute', '--evaluation', evaluation]);
    expect({ code: submitted.code, stderr: submitted.stderr }).toStrictEqual({
      code: 0,
      stderr: '',
    });
    const output = jsonObjectSchema.parse(parseJson(submitted.stdout));
    const data = jsonObjectSchema.parse(output['data']);
    const receiptPath = data['receipt_path'];
    expect.assert(typeof receiptPath === 'string');
    const receipt = submissionReceiptSchema.parse(JSON.parse(await readFile(receiptPath, 'utf8')));
    const request = receipt.request;
    const executionId = receipt.execution_id;
    expect.assert(executionId);
    expect(receipt).toStrictEqual({
      schema_version: 1,
      origin,
      profile: 'default',
      organization_id: org,
      evaluation_id: evaluation,
      request: {
        evaluation_id: evaluation,
        request_id: request.request_id,
        expected_revision: 1,
        input_sha256: reference.sha256,
      },
      request_sha256: canonicalJson(
        toJsonValue({
          evaluation_id: evaluation,
          request_id: request.request_id,
          expected_revision: 1,
          input_sha256: reference.sha256,
        }),
      ).hash,
      created_at: receipt.created_at,
      execution_id: executionId,
    });
    expect(receipt.created_at).toBe(new Date(receipt.created_at).toISOString());
    expect(receiptPath).toBe(
      join(directory, 'receipts', 'submissions', `${request.request_id}.json`),
    );
    const watchArgv = [
      'malm',
      '--api-origin',
      origin,
      '--profile',
      'default',
      '--org',
      org,
      '--allow-loopback-http',
      'execution',
      'watch',
      '--evaluation',
      evaluation,
      '--execution',
      executionId,
      '--request',
      request.request_id,
    ];
    expect(output).toStrictEqual({
      schema_version: '2.0.0',
      ok: true,
      data: {
        execution: {
          evaluation_id: evaluation,
          execution_id: executionId,
          request_id: request.request_id,
          action: 'execute',
          status: 'queued',
          selected_trials: 1,
          cancel_requested_at: null,
          observation: null,
        },
        receipt_path: receiptPath,
        resumed: false,
        next_action: {
          argv: watchArgv,
          cwd: directory,
          actor: 'agent',
        },
      },
      next: `${watchArgv.join(' ')}. Keep receipt: ${receiptPath}`,
    });

    const [row] = (
      await admin.execute(
        sql`SELECT ${executionRowProjection} FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id`,
      )
    ).rows;
    expect.assert(row);
    const contract = executionRowSchema.parse(row);
    const { created_at, updated_at, work_request, ...stable } = contract;
    const { requested_at, traceparent, ...requested } = work_request;
    expect(created_at).toBe(new Date(String(row['created_at'])).toISOString());
    expect(updated_at).toBe(new Date(String(row['updated_at'])).toISOString());
    const selection = sealTrialSelection(config);
    const [selectedTrial] = trialSelectionBatch(executionId, config, selection, 0, 64);
    expect.assert(selectedTrial);
    expect(stable).toStrictEqual({
      id: executionId,
      org_id: org,
      evaluation_id: evaluation,
      config_snapshot: config,
      input_manifest: reference,
      // One scenario, one agent and one repetition select exactly one trial.
      selected_trials: [
        {
          trial_id: selectedTrial.trial_id,
          scenario_id: 'scenario-0',
          coding_agent_index: 0,
          repetition: 1,
          attempt: 1,
        },
      ],
      selection_manifest: selection,
      status: 'queued',
      resources: executionResourcesSchema.parse(executionResourcesFor(config, selection.count)),
      worker_id: null,
      owner_epoch: 0,
      cancel_requested_at: null,
    });
    expect(requested).toStrictEqual({
      action: 'execute',
      action_revision: 1,
      request_id: request.request_id,
      request_hash: receipt.request_sha256,
      state: 'queued',
      requested_by: { kind: 'api-key', id: 'key_test' },
    });
    expect(requested_at).toBe(new Date(requested_at).toISOString());
    // The API telemetry span mints a trace for every accepted request.
    expect(() => traceparentSchema.parse(traceparent)).not.toThrow();
    first = { output, receipt, receiptPath, executionId, selectedTrial: selectedTrial.trial_id };
  });

  test('the controller materializes exactly the frozen selection', async () => {
    expect.assert(first, 'needs the acceptance step; run this file in order');
    const { admin, controller } = server;
    const { receipt, executionId, selectedTrial } = first;
    // HTTP acceptance freezes the selection; the controller creates the queued attempts.
    expect(await pendingControllerMaterializations(controller)).toStrictEqual([
      { org_id: org, execution_id: executionId },
    ]);
    expect(await materializeControllerExecution(controller, org, executionId)).toStrictEqual({
      cursor: 1,
      complete: true,
    });
    expect(await pendingControllerMaterializations(controller)).toStrictEqual([]);
    expect(
      await admin
        .select({
          org_id: attempts.org_id,
          execution_id: attempts.execution_id,
          trial_id: attempts.trial_id,
          attempt: attempts.attempt,
          request_id: attempts.request_id,
          request_sha256: attempts.request_sha256,
          scenario_index: attempts.scenario_index,
          agent_index: attempts.agent_index,
          repetition: attempts.repetition,
          status: attempts.status,
          model_budget: attempts.model_budget,
        })
        .from(attempts),
    ).toStrictEqual([
      {
        org_id: org,
        execution_id: executionId,
        trial_id: selectedTrial,
        attempt: 1,
        request_id: receipt.request.request_id,
        request_sha256: receipt.request_sha256,
        scenario_index: 0,
        agent_index: 0,
        repetition: 1,
        status: 'queued',
        model_budget: { calls: 0, tokens: 0 },
      },
    ]);
    expect(
      (
        await admin.execute(
          sql`SELECT materialized_count::int AS materialized_count,is_materialized FROM malm.executions`,
        )
      ).rows,
    ).toStrictEqual([{ materialized_count: 1, is_materialized: true }]);
  });

  test('replaying the receipt returns the same execution without new work', async () => {
    expect.assert(first, 'needs the acceptance step; run this file in order');
    const { admin } = server;
    const { output, receipt, receiptPath } = first;
    const rows = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
      attemptRows = (
        await admin.execute(sql`SELECT * FROM malm.attempts ORDER BY execution_id,trial_id`)
      ).rows;
    const originalNext = output['next'];
    expect.assert(typeof originalNext === 'string');
    const replayReceipt: Record<string, unknown> = { ...receipt };
    delete replayReceipt['execution_id'];
    const replayPath = await writeReceipt('replay.json', replayReceipt);
    const replay = await cli([
      'eval',
      'execute',
      '--evaluation',
      evaluation,
      '--resume',
      replayPath,
    ]);
    expect({ code: replay.code, stderr: replay.stderr }).toStrictEqual({ code: 0, stderr: '' });
    expect(jsonObjectSchema.parse(parseJson(replay.stdout))).toStrictEqual({
      ...output,
      data: { ...jsonObjectSchema.parse(output['data']), receipt_path: replayPath, resumed: true },
      next: originalNext.replace(receiptPath, replayPath),
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(rows);
    expect(
      (await admin.execute(sql`SELECT * FROM malm.attempts ORDER BY execution_id,trial_id`)).rows,
    ).toStrictEqual(attemptRows);
  });
  return () => first?.receipt;
};
