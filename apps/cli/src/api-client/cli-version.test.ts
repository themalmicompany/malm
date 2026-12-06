import { afterEach, expect, test, vi } from 'vitest';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createHttpClient, readHttpBody } from '@malm/http-client';
import { accountIdentitySchema } from '@malm/contracts';
import { ApiHttpError, requestApiJson } from './client.ts';
import { CliError } from '../errors.ts';
import { setupConflict, setupFailure } from './evals/setup/errors.ts';
import { printError } from '../presentation.ts';

const identity = {
  actor: { kind: 'api-key', id: 'fixture' },
  organization: {
    id: '20000000-0000-4000-8000-000000000001',
    name: 'Fixture',
    status: 'active' as const,
  },
};

const withServer = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  work: (origin: string) => Promise<void>,
) => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    await work(`http://127.0.0.1:${String(address.port)}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      }),
    );
  }
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

test('the CLI version header goes only to the Malm API client', async () => {
  vi.stubGlobal('MALM_CLI_VERSION', '0.4.0');
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  const observed: IncomingHttpHeaders[] = [];
  await withServer(
    (_request, response) => {
      observed.push(_request.headers);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(identity));
    },
    async (origin) => {
      await requestApiJson(origin, 'fixture-only-key', '/v1/me', accountIdentitySchema);
      const unrelated = await createHttpClient(origin)('/.well-known/unrelated');
      await readHttpBody(unrelated.body, 65536);
    },
  );

  expect(observed.map((headers) => headers['malm-cli-version'])).toStrictEqual([
    '0.4.0',
    undefined,
  ]);
});

test('a 426 CLI version error prints the server hint and exits non-zero', async () => {
  vi.stubGlobal('MALM_CLI_VERSION', '0.3.9');
  vi.stubEnv('MALM_TRACEPARENT', undefined);
  const body = {
    error: {
      code: 'CLI_VERSION_UNSUPPORTED',
      message: 'The Malm CLI 0.3.9 is older than the minimum supported version 0.4.0.',
      retryable: false,
      request_id: 'request-fixture',
      hint: 'Install Malm CLI 0.4.0 or later.',
      details: { cli_version: '0.3.9', minimum_cli_version: '0.4.0' },
    },
  };
  await withServer(
    (_request, response) => {
      response.writeHead(426, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    },
    async (origin) => {
      const error = await requestApiJson(
        origin,
        'fixture-only-key',
        '/v1/me',
        accountIdentitySchema,
      ).catch((value: unknown) => value);
      expect(error).toMatchObject({
        code: 'CLI_VERSION_UNSUPPORTED',
        message: body.error.message,
        hint: body.error.hint,
      });

      const stdout: string[] = [];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdout.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      });
      try {
        printError(error instanceof Error ? error : new Error('missing error'), 'json');
      } finally {
        write.mockRestore();
      }

      expect(process.exitCode).toBe(1);
      expect(JSON.parse(stdout.join(''))).toStrictEqual({
        schema_version: '2.0.0',
        ok: false,
        error: {
          code: 'CLI_VERSION_UNSUPPORTED',
          message: body.error.message,
          retryable: false,
          hint: body.error.hint,
          details: {
            cli_version: '0.3.9',
            minimum_cli_version: '0.4.0',
            status: 426,
            request_id: 'request-fixture',
          },
        },
      });
    },
  );
});

test('wrapped setup and execution errors keep the server version error unchanged', () => {
  const unsupported = new ApiHttpError(426, undefined, {
    code: 'CLI_VERSION_UNSUPPORTED',
    message: 'Malm CLI 0.3.9 is older than the minimum supported version 0.4.0.',
    hint: 'Install Malm CLI 0.4.0 or later.',
    retryable: false,
    request_id: 'request-1',
    details: { cli_version: '0.3.9', minimum_cli_version: '0.4.0' },
  });
  expect(
    setupFailure(unsupported, {
      stage: 'create_definition',
      config: '/work/eval.json',
      pending: '/work/.malm/eval.json.lock.pending',
      argv: ['malm', 'eval', 'setup'],
    }),
  ).toBe(unsupported);
  const ordinary = new ApiHttpError(409);
  expect(
    setupFailure(ordinary, {
      stage: 'create_definition',
      config: '/work/eval.json',
      argv: ['malm', 'eval', 'setup'],
    }).code,
  ).toBe('SETUP_REJECTED');
});

test('a conflict names a real evaluation and never resumes a retained receipt', () => {
  const evaluation = '20000000-0000-4000-8000-000000000001';
  const failure = setupFailure(
    setupConflict('The cloud revision changed during setup.', { evaluationId: evaluation }),
    {
      stage: 'save_definition',
      config: '/work/eval.json',
      pending: '/work/.malm/eval.json.lock.pending',
      argv: ['malm', 'eval', 'setup', '--config', '/work/eval.json'],
    },
  );
  expect({
    code: failure.code,
    hint: failure.hint,
    next_action: failure.details?.['next_action'],
  }).toStrictEqual({
    code: 'SETUP_CONFLICT',
    hint: `Read the newer cloud definition with malm eval show --evaluation ${evaluation} before removing the .malm/eval.lock.json entry, then run malm eval setup --evaluation ${evaluation} to update the existing evaluation. Delete the retained setup receipt at /work/.malm/eval.json.lock.pending before repeating setup.`,
    next_action: {
      argv: ['malm', 'eval', 'show', '--evaluation', evaluation],
      cwd: process.cwd(),
    },
  });
});

test('a held setup guard keeps its delete-the-guard hint alongside the resume command', () => {
  const guard = '/work/.malm/eval.lock.json.lock';
  const hint = `If none is, delete ${guard} and retry; the guard is 12 seconds old.`;
  const failure = setupFailure(
    new CliError({
      code: 'SETUP_LOCKED',
      message: 'Another `malm eval setup` may be running.',
      hint,
    }),
    {
      stage: 'save_lock',
      config: '/work/eval.json',
      pending: '/work/.malm/eval.json.lock.pending',
      argv: ['malm', 'eval', 'setup', '--config', '/work/eval.json'],
    },
  );
  expect({
    code: failure.code,
    hint: failure.hint,
    next_action: failure.details?.['next_action'],
  }).toStrictEqual({
    code: 'SETUP_LOCKED',
    hint,
    next_action: {
      argv: ['malm', 'eval', 'setup', '--config', '/work/eval.json', '--resume'],
      cwd: process.cwd(),
    },
  });
});

test('a conflict on first create does not tell the user to remove a lock entry', () => {
  const failure = setupFailure(
    setupConflict('The selected cloud definition differs from the saved creation request.', {
      evaluationId: '20000000-0000-4000-8000-000000000002',
      firstCreate: true,
    }),
    {
      stage: 'save_definition',
      config: '/work/eval.json',
      pending: '/work/.malm/eval.json.lock.pending',
      argv: ['malm', 'eval', 'setup', '--config', '/work/eval.json'],
    },
  );
  expect(failure.hint).toBe(
    'Repeat setup with the evaluation that matches this configuration. Delete the retained setup receipt at /work/.malm/eval.json.lock.pending before repeating setup.',
  );
  expect(failure.hint).not.toContain('eval.lock.json entry');
});
