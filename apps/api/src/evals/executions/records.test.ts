import { executionStatusSchema } from '@malm/eval-contracts';
import { expect, test } from 'vitest';
import { workRequestStateForExecutionStatus } from './records.ts';

test('every execution status maps to one public work request state', () => {
  expect(workRequestStateForExecutionStatus).toStrictEqual({
    queued: 'queued',
    preparing: 'started',
    running: 'started',
    finalizing: 'started',
    stopping: 'started',
    unknown: 'started',
    completed: 'finished',
    failed: 'failed',
    cancelled: 'cancelled',
  });
  expect(Object.keys(workRequestStateForExecutionStatus).sort()).toStrictEqual(
    [...executionStatusSchema.options].sort(),
  );
});
