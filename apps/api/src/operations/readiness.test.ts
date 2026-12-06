import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkReadiness } from './readiness.ts';

const { readFile, request, createHttpClient } = vi.hoisted(() => {
  const request = vi.fn();
  return { readFile: vi.fn(), request, createHttpClient: vi.fn(() => request) };
});
vi.mock('node:fs/promises', () => ({ readFile }));
vi.mock('@malm/http-client', () => ({ createHttpClient }));

afterEach(() => {
  vi.clearAllMocks();
  readFile.mockReset();
  request.mockReset();
});

describe('packaged readiness checks', () => {
  it.each([
    ['api', 204, true, 'http://127.0.0.1:3101', undefined, 4000],
    ['api', 503, false, 'http://127.0.0.1:3101', undefined, 4000],
    ['model-gateway', 200, true, 'https://127.0.0.1:3110', 'trusted-ca', 2000],
    ['model-gateway', 204, false, 'https://127.0.0.1:3110', 'trusted-ca', 2000],
  ] as const)(
    'checks %s response %s with a deadline',
    async (mode, status, ready, origin, ca, timeoutMs) => {
      const body = Readable.from([]);
      readFile.mockResolvedValueOnce('trusted-ca');
      request.mockResolvedValueOnce({ status, body });
      expect(await checkReadiness(mode)).toBe(ready);
      expect({
        client: createHttpClient.mock.calls,
        request: request.mock.calls,
        closed: body.destroyed,
      }).toStrictEqual({
        client: [[origin, ca]],
        request: [['/health/ready', { timeoutMs }]],
        closed: true,
      });
      expect(readFile.mock.calls).toStrictEqual(
        mode === 'model-gateway' ? [['/run/malm-control-ca.pem', 'utf8']] : [],
      );
    },
  );

  it('rejects an unavailable CA before making a worker request', async () => {
    readFile.mockRejectedValueOnce(new Error('missing CA'));
    await expect(checkReadiness('model-gateway')).rejects.toThrow('missing CA');
    expect(request).not.toHaveBeenCalled();
  });
});
