import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../../../database/connection.ts';
import { canonicalJson, sameJson, toJsonValue } from '@malm/contracts';
import {
  controllerResultEntrySchema,
  controllerResultPageSchema,
  trialAt,
  checkpointReferenceSchema,
  nativeCheckpointLimits,
  type controllerExecutionActionSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { withControllerAction } from './ownership.ts';
import { latestSavedGrade } from '../../history/verdicts.ts';
import { readControllerResultRow } from '../../../results/controller.ts';
import type { controllerActionWorkRowSchema } from './actions.schema.ts';
import { controllerReportPageRowSchema } from './actions.schema.ts';
import { conflict, controllerReportKey, type Scope } from './report.ts';

type WorkRow = z.infer<typeof controllerActionWorkRowSchema>;
type Reference = z.infer<typeof checkpointReferenceSchema>;
type PageItem = Omit<
  z.infer<typeof controllerReportPageRowSchema>,
  'outcome' | 'grading_revision' | 'evidence_lost'
>;

/**
 * A started attempt must carry the checkpoint its frozen result row proves; an unstarted one, or
 * a started one whose capture ended failed (evidence lost), has none.
 */
const requireEntryCheckpoint = async (
  client: Transaction,
  scope: Scope,
  item: PageItem & { evidenceLost: boolean },
) => {
  if (item.task_may_have_started && !item.evidenceLost) {
    const source = await readControllerResultRow(
      client,
      scope.org_id,
      scope.evaluation_id,
      scope.execution_id,
      item,
    );
    if (!item.checkpoint || !sameJson(source.ref, item.checkpoint)) {
      throw conflict();
    }
  } else if (item.checkpoint) {
    throw conflict();
  }
};

const reportPageEntry = async (
  client: Transaction,
  scope: Scope,
  source: {
    row: WorkRow;
    selection: NonNullable<WorkRow['selection_manifest']>;
    raw: Record<string, unknown>;
  },
) => {
  const {
    outcome,
    grading_revision: gradingRevision,
    evidence_lost: evidenceLost,
    ...item
  } = controllerReportPageRowSchema.parse(source.raw);
  const trial = trialAt(
    scope.execution_id,
    source.row.config,
    source.selection.ordinals?.[item.ordinal] ?? item.ordinal,
  );
  if (trial.trial_id !== item.trial_id) {
    throw conflict();
  }
  await requireEntryCheckpoint(client, scope, { ...item, evidenceLost });
  return controllerResultEntrySchema.parse({
    ...item,
    ...(outcome ? { grading: outcome } : {}),
    ...(gradingRevision ? { grading_revision: gradingRevision } : {}),
    scenario_id: trial.scenario_id,
    coding_agent_index: trial.coding_agent_index,
    repetition: trial.repetition,
  });
};

/** Drops the oldest entries until the page fits the metadata limit; one oversized entry conflicts. */
const fitReportPage = (page: z.infer<typeof controllerResultPageSchema>) => {
  while (canonicalJson(toJsonValue(page)).bytes.length > nativeCheckpointLimits.metadata) {
    if (page.entries.length === 1) {
      throw conflict();
    }
    page.entries.shift();
  }
  return page;
};

/** Read immutable selected attempts in reverse batches so pages can be linked without a giant manifest. */
export const readControllerReportPage = (pool: Database, scope: Scope) =>
  withControllerAction(pool, scope, async (client, row, action) => {
    const cursor = action.report;
    const selection = row.selection_manifest;
    if (action.phase !== 'report' || !cursor || !selection) {
      throw conflict();
    }
    if (cursor.before_ordinal === 0) {
      return null;
    }
    const result = await client.execute(
      sql`SELECT a.trial_id,a.attempt,a.status,a.task_may_have_started,a.checkpoint,a.capture->'outcome' AS outcome,a.ordinal::float8 AS ordinal,g.outcome AS grading_revision,a.retention_state='lost' AS evidence_lost
        FROM (SELECT DISTINCT ON (scenario_index,agent_index,repetition) scenario_index,agent_index,repetition,attempt,org_id,execution_id,trial_id,status,may_have_started AS task_may_have_started,checkpoint,capture,retention_state,((scenario_index*${row.config.agents.length}+agent_index)*${row.config.settings.repetitions}+repetition-1) AS ordinal FROM malm.attempts WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid AND ((scenario_index*${row.config.agents.length}+agent_index)*${row.config.settings.repetitions}+repetition-1)<${cursor.before_ordinal} ORDER BY scenario_index DESC,agent_index DESC,repetition DESC,attempt DESC LIMIT 100) a
        ${latestSavedGrade(scope.action_revision)} ORDER BY a.ordinal DESC`,
    );
    const entries = [];
    if (result.rows.length !== Math.min(100, cursor.before_ordinal)) {
      throw conflict();
    }
    for (const raw of result.rows.toReversed()) {
      entries.push(await reportPageEntry(client, scope, { row, selection, raw }));
    }
    return fitReportPage(
      controllerResultPageSchema.parse({
        ...scope,
        protocol: 'controller_result_page_v1',
        selection_sha256: selection.sha256,
        entries,
        next: cursor.head,
      }),
    );
  });

type ReportTransfer = {
  reference: Reference;
  kind: 'page' | 'manifest';
  nextOrdinal: number;
  entries: number;
};

const transferOffCursor = (transfer: ReportTransfer, before: number) =>
  transfer.kind === 'page'
    ? transfer.entries === 0 || transfer.nextOrdinal + transfer.entries !== before
    : transfer.nextOrdinal !== 0 || transfer.entries !== 0 || before !== 0;

const transferInvalid = (scope: Scope, transfer: ReportTransfer, before: number) =>
  transfer.reference.key !== controllerReportKey(scope, transfer.reference.sha256, transfer.kind) ||
  transfer.reference.bytes > nativeCheckpointLimits.metadata ||
  !Number.isSafeInteger(transfer.nextOrdinal) ||
  !Number.isSafeInteger(transfer.entries) ||
  transfer.nextOrdinal < 0 ||
  transfer.entries < 0 ||
  transfer.entries > 100 ||
  transferOffCursor(transfer, before);

/** Every metadata I/O attempt is charged before the SDK call; uncertainty never refunds it. */
export const grantControllerReportTransfer = (
  pool: Database,
  scope: Scope,
  transfer: ReportTransfer,
) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    const ref = checkpointReferenceSchema.parse(transfer.reference);
    const { kind, nextOrdinal, entries } = transfer;
    const cursor = action.report;
    if (
      action.phase !== 'report' ||
      action.state === 'finished' ||
      !cursor ||
      transferInvalid(scope, { ...transfer, reference: ref }, cursor.before_ordinal)
    ) {
      throw conflict();
    }
    const inflight = { kind, checkpoint: ref, next_ordinal: nextOrdinal, entries };
    if (cursor.inflight && !sameJson(cursor.inflight, inflight)) {
      throw conflict();
    }
    const bytes = ref.bytes * 2;
    const next = {
      ...action,
      state: 'requested' as const,
      report: {
        ...cursor,
        bytes: cursor.bytes + bytes,
        operations: cursor.operations + 2,
        inflight,
      },
    };
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,uploaded_bytes=uploaded_bytes+${bytes},upload_operations=upload_operations+2,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  });

const pageAlreadyAcknowledged = (
  action: z.infer<typeof controllerExecutionActionSchema>,
  reference: Reference,
) => {
  const cursor = action.report;
  return (
    action.phase === 'report' &&
    cursor &&
    !cursor.inflight &&
    cursor.head &&
    sameJson(cursor.head, reference)
  );
};

export const acknowledgeControllerReportPage = (
  pool: Database,
  scope: Scope,
  reference: Reference,
) =>
  withControllerAction(pool, scope, async (client, _row, action) => {
    const cursor = action.report;
    if (pageAlreadyAcknowledged(action, reference)) {
      return;
    }
    if (
      action.phase !== 'report' ||
      !cursor ||
      !cursor.inflight ||
      cursor.inflight.kind !== 'page' ||
      !sameJson(cursor.inflight.checkpoint, reference)
    ) {
      throw conflict();
    }
    const next = {
      ...action,
      report: {
        ...cursor,
        before_ordinal: cursor.inflight.next_ordinal,
        head: reference,
        entries: cursor.entries + cursor.inflight.entries,
        inflight: null,
      },
    };
    await client.execute(
      sql`UPDATE malm.execution_states SET action=${toJsonValue(next)}::jsonb,updated_at=clock_timestamp() WHERE org_id=${scope.org_id}::uuid AND execution_id=${scope.execution_id}::uuid`,
    );
  });
