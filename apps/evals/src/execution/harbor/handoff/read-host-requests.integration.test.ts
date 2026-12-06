import { v4 as randomUUID } from 'uuid';
import { PassThrough, Duplex } from 'node:stream';
import { createInterface } from 'node:readline';
import { expect, test } from 'vitest';
import { parseJson } from '@malm/contracts';
import { evalErrors, EvaluationError } from '../../errors.ts';
import { readHostRequests } from './read-host-requests.ts';

test('a waiting admission cannot block a release response on the lifecycle channel', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const channel = Duplex.from({ readable: input, writable: output });
  const replies = createInterface({ input: output });
  const admission = Promise.withResolvers<undefined>();
  const admissionId = randomUUID();
  const releaseId = randomUUID();
  const received: string[] = [];
  const reading = (async () => {
    for await (const line of replies) {
      received.push(line);
    }
  })();
  const consume = readHostRequests(
    channel,
    () => Promise.resolve('trial'),
    async (_body, id) => {
      if (id === admissionId) {
        await admission.promise;
      } else {
        admission.resolve(undefined);
      }
      return { admission_id: id };
    },
    (error) => {
      throw error;
    },
  );
  input.write(JSON.stringify({ event: 'model_admit', request_id: admissionId }) + '\n');
  input.write(JSON.stringify({ event: 'model_release', request_id: releaseId }) + '\n');
  await new Promise<void>((resolve) => setImmediate(resolve));
  input.end();
  await consume;
  output.end();
  await reading;
  expect(received.map((line) => parseJson(line))).toStrictEqual([
    { request_id: releaseId, admission_id: releaseId },
    { request_id: admissionId, admission_id: admissionId },
  ]);
});

test.each([
  {
    label: 'a structured Malm error',
    error: () => new EvaluationError(evalErrors.missingEnvironmentValues(['ANTHROPIC_API_KEY'])),
    expected:
      'EVAL_MODEL_ADMISSION_REFUSED: Missing required evaluation environment variable: ANTHROPIC_API_KEY. No evaluation execution was started.',
  },
  {
    label: 'a structured Malm error outside the allowlist',
    error: () =>
      new EvaluationError(
        evalErrors.readinessFailed({ message: 'synthetic-secret-value' }, '/tmp'),
      ),
    expected:
      'EVAL_MODEL_ADMISSION_REFUSED: Malm could not complete this lifecycle request. Inspect saved run evidence.',
  },
  {
    label: 'an unknown error',
    error: () => new Error('synthetic-secret-value'),
    expected:
      'EVAL_MODEL_ADMISSION_REFUSED: Malm could not complete this lifecycle request. Inspect saved run evidence.',
  },
])(
  'a refused model admission replies with a stable code for $label',
  async ({ error, expected }) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const channel = Duplex.from({ readable: input, writable: output });
    const replies = createInterface({ input: output });
    const admissionId = randomUUID();
    const received: string[] = [];
    const reading = (async () => {
      for await (const line of replies) {
        received.push(line);
      }
    })();
    const consume = readHostRequests(
      channel,
      () => Promise.resolve('trial'),
      () => Promise.reject(error()),
      () => undefined,
    );
    input.write(JSON.stringify({ event: 'model_admit', request_id: admissionId }) + '\n');
    input.end();
    await consume;
    output.end();
    await reading;
    expect(received.map((line) => parseJson(line))).toStrictEqual([
      { request_id: admissionId, error: expected },
    ]);
  },
);
