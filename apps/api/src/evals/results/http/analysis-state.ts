import type { analysisStatusSchema } from '@malm/eval-contracts';
import type { z } from 'zod';

/** The stored ready-source counters the labels report without recomputing coverage. */
type StoredSource = {
  config: unknown;
  kind?: 'ready';
  selection?: { selected: number; total: number };
};
type AnalysisRow = {
  id: string;
  status: z.infer<typeof analysisStatusSchema>['status'];
  message: string | null;
  source: StoredSource;
};
type AnalysisStatus = Pick<
  z.infer<typeof analysisStatusSchema>,
  'id' | 'status' | 'is_source_current' | 'is_settings_current'
>;

const failedReplacement = new Set(['error', 'cancelled', 'recovery_required']);

/**
 * Server-computed state labels for one private analysis view. `current` and `newer`
 * (later analyses by the same reviewer, newest first) come from the tenant transaction
 * that served the request, so the page never re-derives staleness, replacement or
 * partial coverage in the browser.
 */
export const analysisStateLabels = (
  row: AnalysisRow,
  current: AnalysisStatus,
  newer: AnalysisStatus['status'][],
): string[] => {
  const labels: string[] = [];
  if (row.status === 'completed') {
    if (current.is_source_current && current.is_settings_current) {
      labels.push('Current');
    } else {
      if (!current.is_source_current) {
        labels.push('Stale: the source evidence changed since this analysis');
      }
      if (!current.is_settings_current) {
        labels.push('Stale: the analyst settings changed since this analysis');
      }
    }
    if (newer.includes('completed')) {
      labels.push('A newer analysis exists');
    } else if (newer[0] && failedReplacement.has(newer[0])) {
      labels.push(`A newer analysis attempt ${newer[0]}; this is the last successful result`);
    }
  } else {
    labels.push(`Analysis ${row.status}`);
    if (row.message) {
      labels.push(row.message);
    }
  }
  if (
    row.source.kind === 'ready' &&
    row.source.selection &&
    row.source.selection.selected < row.source.selection.total
  ) {
    labels.push(
      `Partial: ${String(row.source.selection.selected)} of ${String(row.source.selection.total)} trials were ready`,
    );
  }
  return labels;
};
