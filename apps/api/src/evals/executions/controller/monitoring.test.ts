import { describe, expect, test } from 'vitest';
import {
  controllerAnalysisWaitingMetric,
  readControllerAnalysisWaiting,
  readControllerCounts,
} from './monitoring.ts';
import { controllerAnalysisWaitingSchema } from './monitoring.schema.ts';

const pool = (rows: unknown[]) => ({ execute: () => Promise.resolve({ rows }) });

describe('controller attempt counts', () => {
  test('parses the definer aggregate across organizations', async () => {
    await expect(
      readControllerCounts(
        pool([
          { status: 'running', retention_state: 'held', count: '2', unobserved_running: '1' },
          { status: 'queued', retention_state: 'none', count: '1', unobserved_running: '0' },
        ]),
        '60000000-0000-4000-8000-000000000001',
        [],
      ),
    ).resolves.toStrictEqual([
      { status: 'running', retention_state: 'held', count: 2, unobserved_running: 1 },
      { status: 'queued', retention_state: 'none', count: 1, unobserved_running: 0 },
    ]);
  });

  test('rejects an aggregate row that leaks identifiers', async () => {
    await expect(
      readControllerCounts(
        pool([
          {
            status: 'running',
            retention_state: 'held',
            count: '2',
            unobserved_running: '1',
            org_id: 'fixture',
          },
        ]),
        '60000000-0000-4000-8000-000000000001',
        [],
      ),
    ).rejects.toThrow();
  });
});

describe('controller analysis waiting age', () => {
  test('reports no waiting analysis as zero', async () => {
    await expect(
      readControllerAnalysisWaiting(pool([{ oldest_waiting_seconds: '0' }])),
    ).resolves.toStrictEqual(0);
  });

  test('reports the age of one waiting analysis', async () => {
    await expect(
      readControllerAnalysisWaiting(pool([{ oldest_waiting_seconds: '901' }])),
    ).resolves.toStrictEqual(901);
  });

  test('reports the age of the oldest of several waiting analyses', async () => {
    await expect(
      readControllerAnalysisWaiting(pool([{ oldest_waiting_seconds: '1200' }])),
    ).resolves.toStrictEqual(1200);
  });

  test('validates the aggregate row and rejects extra identifiers', () => {
    expect(controllerAnalysisWaitingSchema.parse({ oldest_waiting_seconds: '7' })).toStrictEqual({
      oldest_waiting_seconds: 7,
    });
    expect(() => controllerAnalysisWaitingSchema.parse({ oldest_waiting_seconds: '-1' })).toThrow();
    expect(() =>
      controllerAnalysisWaitingSchema.parse({ oldest_waiting_seconds: 1, org_id: 'fixture' }),
    ).toThrow();
  });
});

describe('controller analysis waiting metric', () => {
  test('exports the observed age when fresh', () => {
    expect(controllerAnalysisWaitingMetric(true, 0)).toStrictEqual(
      'malm_controller_analysis_oldest_waiting_seconds 0',
    );
    expect(controllerAnalysisWaitingMetric(true, 901)).toStrictEqual(
      'malm_controller_analysis_oldest_waiting_seconds 901',
    );
  });

  test('exports NaN when the observation is stale', () => {
    expect(controllerAnalysisWaitingMetric(false, 901)).toStrictEqual(
      'malm_controller_analysis_oldest_waiting_seconds NaN',
    );
  });
});
