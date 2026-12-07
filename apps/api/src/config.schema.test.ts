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

const redirect = (uri: string, local: '0' | '1') =>
  apiConfigSchema.safeParse({
    ...base,
    CONNECTION_OAUTH_REDIRECT_URI: uri,
    LOCAL_PLAN_SECRETS: local,
  });
const callback = '/v1/connections/oauth/callback';

test('the OAuth redirect may be loopback http on the local server only', () => {
  for (const host of ['127.0.0.1:3100', '[::1]:3100', 'localhost:3100']) {
    expect(redirect(`http://${host}${callback}`, '1').success).toBe(true);
    const hosted = redirect(`http://${host}${callback}`, '0');
    expect(hosted.error?.issues.map((issue) => issue.path)).toStrictEqual([
      ['CONNECTION_OAUTH_REDIRECT_URI'],
    ]);
  }
  expect(redirect(`https://api.example.test${callback}`, '0').success).toBe(true);
});

test('the OAuth redirect refuses non-loopback http even on the local server', () => {
  for (const uri of [
    `http://api.example.test${callback}`,
    `http://127.0.0.1.example.test${callback}`,
    `http://10.0.0.1${callback}`,
    `http://127.0.0.1:3100/other`,
  ]) {
    expect(redirect(uri, '1').success).toBe(false);
  }
});
