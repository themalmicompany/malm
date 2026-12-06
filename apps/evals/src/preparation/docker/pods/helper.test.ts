import { expect, test } from 'vitest';
import { decodePreparationPodLog, preparationPodFramePrefix } from './helper.ts';

test('a log without a terminal frame is incomplete', () => {
  const log = decodePreparationPodLog(
    Buffer.from(`${preparationPodFramePrefix} OUT ${Buffer.from('out').toString('base64')}`),
  );
  expect(log.complete).toBe(false);
  expect(log.stdout).toStrictEqual(Buffer.from('out'));
});

test('the decoder keeps stdout and stderr separate and binary-safe', () => {
  const log = decodePreparationPodLog(
    Buffer.from(
      [
        `${preparationPodFramePrefix} OUT ${Buffer.from([0, 1, 255]).toString('base64')}`,
        `${preparationPodFramePrefix} ERR ${Buffer.from('err\n').toString('base64')}`,
        `${preparationPodFramePrefix} EXIT ${Buffer.from('3').toString('base64')}`,
      ].join('\n'),
    ),
  );
  expect(log).toStrictEqual({
    stdout: Buffer.from([0, 1, 255]),
    stderr: Buffer.from('err\n'),
    exitCode: 3,
    limited: false,
    complete: true,
  });
});
