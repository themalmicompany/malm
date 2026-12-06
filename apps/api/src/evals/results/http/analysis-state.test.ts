import { expect, test } from 'vitest';
import { analysisStateLabels } from './analysis-state.ts';

type Row = Parameters<typeof analysisStateLabels>[0];
type Status = Parameters<typeof analysisStateLabels>[1];

const analysisId = '10000000-0000-4000-8000-000000000001';

const row = (
  patch: Partial<Pick<Row, 'status' | 'message'>> & {
    ready?: { selected: number; total: number };
  } = {},
): Row => ({
  id: analysisId,
  status: patch.status ?? 'completed',
  message: patch.message ?? null,
  // Only the ready variant's selected/total counters matter to the labels.
  source: patch.ready ? { config: {}, kind: 'ready', selection: patch.ready } : { config: {} },
});

const status = (patch: Partial<Status> = {}): Status => ({
  id: analysisId,
  status: 'completed',
  is_source_current: true,
  is_settings_current: true,
  ...patch,
});

test('a completed analysis over unchanged evidence and settings is current', () => {
  expect(analysisStateLabels(row(), status(), [])).toStrictEqual(['Current']);
});

test('stale source, stale settings and both are labelled separately', () => {
  expect(analysisStateLabels(row(), status({ is_source_current: false }), [])).toStrictEqual([
    'Stale: the source evidence changed since this analysis',
  ]);
  expect(analysisStateLabels(row(), status({ is_settings_current: false }), [])).toStrictEqual([
    'Stale: the analyst settings changed since this analysis',
  ]);
  expect(
    analysisStateLabels(
      row(),
      status({ is_source_current: false, is_settings_current: false }),
      [],
    ),
  ).toStrictEqual([
    'Stale: the source evidence changed since this analysis',
    'Stale: the analyst settings changed since this analysis',
  ]);
});

test('an unfinished or failed analysis shows its status and message', () => {
  expect(
    analysisStateLabels(
      row({ status: 'error', message: 'Analysis failed. Inspect private attempt diagnostics.' }),
      status({ status: 'error' }),
      [],
    ),
  ).toStrictEqual(['Analysis error', 'Analysis failed. Inspect private attempt diagnostics.']);
});

test('a newer failed attempt by the same reviewer marks this as the last success', () => {
  expect(analysisStateLabels(row(), status(), ['recovery_required'])).toStrictEqual([
    'Current',
    'A newer analysis attempt recovery_required; this is the last successful result',
  ]);
});

test('a newer completed analysis wins over a later failure', () => {
  expect(analysisStateLabels(row(), status(), ['error', 'completed'])).toStrictEqual([
    'Current',
    'A newer analysis exists',
  ]);
});

test('newer work that is still running claims nothing', () => {
  expect(analysisStateLabels(row(), status(), ['running'])).toStrictEqual(['Current']);
});

test('a ready source is partial only when some trials were not ready', () => {
  expect(
    analysisStateLabels(row({ ready: { selected: 3, total: 5 } }), status(), []),
  ).toStrictEqual(['Current', 'Partial: 3 of 5 trials were ready']);
  expect(
    analysisStateLabels(row({ ready: { selected: 5, total: 5 } }), status(), []),
  ).toStrictEqual(['Current']);
});
