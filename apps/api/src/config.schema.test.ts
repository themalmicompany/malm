import { expect, test } from 'vitest';
import { apiConfigSchema } from './config.schema.ts';

const base = {
  DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:5432/unused',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_ACCESS_KEY_ID: 'fixture',
  S3_SECRET_ACCESS_KEY: 'fixture',
  AUTH_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:5432/auth',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  BETTER_AUTH_URL: 'https://api.example.test',
};

test('the API refuses to start without the three built-in auth settings', () => {
  const config = apiConfigSchema.parse(base);
  expect(config.BETTER_AUTH_URL).toBe('https://api.example.test');
  for (const missing of ['AUTH_DATABASE_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL'] as const) {
    for (const value of [undefined, '']) {
      const result = apiConfigSchema.safeParse({ ...base, [missing]: value });
      expect({
        success: result.success,
        paths: result.error?.issues.map((issue) => issue.path),
      }).toStrictEqual({ success: false, paths: [[missing]] });
    }
  }
});

test('MIN_CLI_VERSION accepts only an exact MAJOR.MINOR.PATCH version', () => {
  expect(apiConfigSchema.parse({ ...base, MIN_CLI_VERSION: '0.4.0' }).MIN_CLI_VERSION).toBe(
    '0.4.0',
  );
  expect(apiConfigSchema.parse({ ...base, MIN_CLI_VERSION: '' }).MIN_CLI_VERSION).toBeUndefined();
  for (const value of ['0.4', 'v0.4.0', '0.4.0-beta.1', 'latest', '04.0.0', '0.4.0.1']) {
    const result = apiConfigSchema.safeParse({ ...base, MIN_CLI_VERSION: value });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('MIN_CLI_VERSION');
    }
  }
});
