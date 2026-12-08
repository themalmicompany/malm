import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { evaluation, type SubmissionServer } from './submission.fixture.ts';

const message =
  'No AI provider credential is set for deepseek, so this server cannot run trials. Run malm ai-providers to add an API key or a Claude plan.';

const anyString: unknown = expect.any(String);

/** A server whose model gateway serves no model reports the missing provider before any work is created. */
export const noProviderSubmissionTests = (server: SubmissionServer) => {
  const { cli, failureOf } = server;

  test('the dry run and execute fail with AI_PROVIDER_MISSING', async () => {
    const { admin } = server;
    const before = (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows;

    const preview = await cli(['eval', 'execute', '--evaluation', evaluation, '--dry-run']);
    expect({ code: preview.code, stderr: preview.stderr }).toStrictEqual({ code: 1, stderr: '' });
    expect(JSON.parse(preview.stdout)).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'AI_PROVIDER_MISSING',
        message,
        retryable: false,
        hint: 'Run malm ai-providers to add an API key or a Claude plan, then retry.',
      },
    });

    const executed = await cli(['eval', 'execute', '--evaluation', evaluation]);
    expect({ code: executed.code, stderr: executed.stderr }).toStrictEqual({ code: 1, stderr: '' });
    const { output, correlation } = failureOf(executed.stdout);
    const apiHint =
      'Read the current resource and revision, then reconcile the same request before changing it.';
    expect(output).toStrictEqual({
      schema_version: '2.0.0',
      ok: false,
      error: {
        code: 'AI_PROVIDER_MISSING',
        message,
        retryable: false,
        hint: 'Run malm ai-providers to add an API key or a Claude plan, then retry.',
        details: {
          request_id: anyString,
          receipt_path: anyString,
          outcome_uncertain: false,
          status: 409,
          api_error: {
            code: 'AI_PROVIDER_MISSING',
            message,
            hint: apiHint,
            status: 409,
            request_id: correlation,
          },
        },
      },
    });
    expect(
      (await admin.execute(sql`SELECT * FROM malm.executions ORDER BY id`)).rows,
    ).toStrictEqual(before);
  });
};
