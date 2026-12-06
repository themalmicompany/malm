import { runInNewContext } from 'node:vm';
import { expect, test } from 'vitest';
import { browserRedirectTargetScript } from './sign-in-page.ts';

/**
 * Runs the page's own return-target function with fixed arguments. The function
 * is page data, so this is the only place that executes it; the allowed origins
 * always arrive from the server's JSON block.
 */
const redirectTarget = (raw: string | null, allowedOrigins: string[]) => {
  const sandbox: { result?: string; URL: typeof URL } = { URL };
  runInNewContext(
    `${browserRedirectTargetScript}\nresult = redirectTarget(${JSON.stringify(raw)}, ${JSON.stringify(
      allowedOrigins,
    )});`,
    sandbox,
  );
  return sandbox.result;
};

const reportsOrigin = 'https://reports.example.test';
const apiOrigin = 'http://127.0.0.1:3100';

test('a return target on an allowed origin is followed', () => {
  for (const origin of [reportsOrigin, apiOrigin]) {
    expect(
      redirectTarget(`${origin}/orgs/org_1/reports/rev_1?view=frame`, [apiOrigin, reportsOrigin]),
    ).toBe(`${origin}/orgs/org_1/reports/rev_1?view=frame`);
  }
});

test('a missing or malformed return target falls back to the members page', () => {
  for (const raw of [null, '', 'not a url', '//evil.example/path', 'javascript:alert(1)']) {
    expect(redirectTarget(raw, [apiOrigin, reportsOrigin])).toBe('/members');
  }
});

test('a foreign origin is refused even when it looks like an allowed one', () => {
  for (const raw of [
    'https://evil.example/steal',
    'https://reports.example.test.evil.example/steal',
    'https://reports.example.test@evil.example/steal',
    'https://reports.example.test:8443/steal',
    'http://reports.example.test/steal',
  ]) {
    expect(redirectTarget(raw, [apiOrigin, reportsOrigin])).toBe('/members');
  }
});

test('an empty allow list never redirects off the API', () => {
  expect(redirectTarget(`${reportsOrigin}/report`, [])).toBe('/members');
});
