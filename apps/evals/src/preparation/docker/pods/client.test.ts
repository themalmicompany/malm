import { expect, test } from 'vitest';
import { preparationPodRefusal } from './client.ts';

const status = (message: string, extra: Record<string, unknown> = {}) =>
  Buffer.from(JSON.stringify({ apiVersion: 'v1', kind: 'Status', message, ...extra }));

test('an admission denial names the policy rather than a ServiceAccount grant', () => {
  const error = preparationPodRefusal(
    403,
    status('admission webhook "preparation.malm.io" denied the request: privileged pod'),
  );
  expect(error).toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  expect(error.message).toContain('The admission policy denied the preparation pod');
  expect(error.message).toContain('admission webhook');
  expect(error.message).not.toContain('ServiceAccount');
});

test('a Forbidden status with field-value causes is an admission denial even without the word admission', () => {
  const error = preparationPodRefusal(
    403,
    status('The request was denied.', {
      reason: 'Forbidden',
      details: {
        causes: [
          {
            reason: 'FieldValueForbidden',
            message: 'the preparation policy requires a digest-pinned image',
          },
        ],
      },
    }),
  );
  expect(error).toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  expect(error.message).toContain('The admission policy denied the preparation pod');
  expect(error.message).not.toContain('ServiceAccount');
});

test('a restricted pod-security denial is an admission denial', () => {
  const error = preparationPodRefusal(
    403,
    status(
      'pods "run" is forbidden: violates PodSecurity "restricted:latest": runAsNonRoot != true',
    ),
  );
  expect(error).toMatchObject({ code: 'PREPARATION_POD_FAILED' });
  expect(error.message).toContain('The admission policy denied the preparation pod');
  expect(error.message).not.toContain('ServiceAccount');
});

test('a plain 403 remains an access refusal', () => {
  const error = preparationPodRefusal(
    403,
    status('pods is forbidden: User cannot get resource "pods"'),
  );
  expect(error).toMatchObject({ code: 'PREPARATION_POD_ACCESS_MISSING' });
  expect(error.message).toContain('ServiceAccount');
});

test('an invalid pod answer carries the API message', () => {
  const error = preparationPodRefusal(422, status('Pod is invalid: spec.containers'));
  expect(error).toMatchObject({ code: 'PREPARATION_POD_INVALID' });
  expect(error.message).toContain('Pod is invalid');
});
