import { expect, test } from 'vitest';

import { parseWebGradeReport } from './index.ts';

const report = {
  schema_version: '1.0.0',
  kind: 'web',
  grader: { name: 'malm', version: '0.0.0' },
  scope: {
    source: 'local-http',
    cache: 'none',
    rendering: 'http-response-only',
    crawling: 'none',
  },
  target: {
    requested_url: 'https://example.com',
    final_url: 'https://www.example.com/',
    origin: 'https://www.example.com',
  },
  started_at: '2026-09-08T09:00:00.000Z',
  completed_at: '2026-09-08T09:00:01.000Z',
  summary: { pass: 2, fail: 1, advisory: 1, 'not-measured': 0 },
  categories: [
    {
      id: 'discoverability',
      question: 'Can an agent find machine-readable resources?',
      summary: { pass: 1, fail: 0, advisory: 1, 'not-measured': 0 },
      checks: [
        {
          id: 'agent-guide',
          grade_check: 'Agent guide',
          outcome: 'pass',
          why: 'A machine-readable guide is published.',
          fix_suggestion: 'No change needed.',
          evidence: [
            {
              kind: 'http-response',
              summary: 'The guide was retrieved.',
              url: 'https://www.example.com/llms.txt',
              method: 'GET',
              request_headers: [{ name: 'accept', value: 'text/markdown' }],
              status: 200,
              content_type: 'text/plain',
            },
          ],
        },
        {
          id: 'discoverability.a2a',
          grade_check: 'A2A agent card',
          outcome: 'advisory',
          why: 'No A2A agent card was found at the standard local path.',
          fix_suggestion: 'Publish /.well-known/agent-card.json when an A2A interface exists.',
          evidence: [
            {
              kind: 'http-response',
              summary: 'The standard A2A path was not found.',
              url: 'https://www.example.com/.well-known/agent-card.json',
              method: 'GET',
              status: 404,
            },
          ],
        },
      ],
    },
    {
      id: 'usability',
      question: 'Can an agent retrieve and understand the page and published resources?',
      summary: { pass: 1, fail: 1, advisory: 0, 'not-measured': 0 },
      checks: [
        {
          id: 'usability.page-response',
          grade_check: 'Page response',
          outcome: 'pass',
          why: 'The final page returned HTML successfully.',
          fix_suggestion: 'No change needed.',
          evidence: [
            {
              kind: 'http-response',
              summary: 'The final page returned HTML.',
              url: 'https://www.example.com/',
              method: 'GET',
              status: 200,
              content_type: 'text/html; charset=utf-8',
            },
          ],
        },
        {
          id: 'usability.page-description',
          grade_check: 'Page description',
          outcome: 'fail',
          why: 'The final page has no meta description.',
          fix_suggestion: 'Add a concise meta description.',
          evidence: [
            {
              kind: 'html-element',
              summary: 'No matching meta element was found.',
              url: 'https://www.example.com/',
              selector: 'meta[name="description"]',
            },
          ],
        },
      ],
    },
  ],
} as const;

test('parses a self-contained report with both grade categories', () => {
  const parsed = parseWebGradeReport(report);

  expect(parsed).toStrictEqual(report);
});

test('rejects summaries that do not match the checks', () => {
  expect(() =>
    parseWebGradeReport({ ...report, summary: { ...report.summary, pass: 3 } }),
  ).toThrow();
});

test('rejects a report missing either required category', () => {
  expect(() =>
    parseWebGradeReport({
      ...report,
      categories: [report.categories[0], report.categories[0]],
    }),
  ).toThrow();
});

test('rejects a numeric score outside the canonical report contract', () => {
  expect(() => parseWebGradeReport({ ...report, score: 51 })).toThrow();
});

test('rejects a report type in place of the surface discriminator', () => {
  expect(() => parseWebGradeReport({ ...report, kind: 'web-grade' })).toThrow();
});
