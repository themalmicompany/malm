/// <reference lib="dom" />

import { expect, test } from 'vitest';
import puppeteer from 'puppeteer-core';
import type { Page } from 'puppeteer-core';
import { frameReportHeaders } from '../../../../../api/src/evals/results/http/interactive-report.ts';
import {
  readerHeaders,
  readerPage,
} from '../../../../../api/src/evals/results/http/reader-page.ts';
import { ensurePdfBrowser } from '../../pdf/ensure-pdf-browser.ts';
import { renderHtmlReport } from '../render-html-report.ts';
import { summarizeScenarioResults } from '../../../grading/shared/summarize-scenario-results.ts';
import type { ReportTrial, ReportExecution } from '../state/html-format.ts';
import { trial as reportTrial } from '../fixtures/render-trial-summary.fixture.ts';

type MaliciousResult = { ok: boolean; value?: string; error?: string };
type MaliciousResults = {
  cookieRead?: MaliciousResult;
  cookieWrite?: MaliciousResult;
  parentDocument?: MaliciousResult;
  localStorage?: MaliciousResult;
  documentDomain?: MaliciousResult;
  windowOpen?: MaliciousResult;
  topNavigation?: MaliciousResult;
  postMessage?: MaliciousResult;
  fetch?: MaliciousResult;
  xhr?: MaliciousResult;
};

declare global {
  interface Window {
    maliciousResults?: MaliciousResults;
  }
}

const origin = 'https://reports.test';
const evaluation = '20000000-0000-4000-8000-000000000002';
const execution = '20000000-0000-4000-8000-000000000003';
const revision = 'b'.repeat(64);
const readerUrl = `${origin}/orgs/org_fixture/evaluations/${evaluation}/executions/${execution}/reports/${revision}`;
const frameUrl = `${readerUrl}?view=frame`;
const readerHtml = readerPage(revision);
const frameHeaders = (body: string) => frameReportHeaders(Buffer.byteLength(body));

const reportHtml = async (): Promise<string> => {
  const agent: ReportTrial['coding_agent'] = {
    kind: 'codex',
    model: 'browser-model',
    auth: { kind: 'api-key', key_env: 'TEST_KEY' },
  };
  const trials = (['passed', 'failed', 'not_graded'] as const).map(
    (result, index): ReportTrial => ({
      trial: {
        trial_id: `trial-${String(index)}`,
        execution_id: 'eval-browser',
        attempt: 1,
        scenario_id: 'lookup',
        coding_agent_index: 0,
        repetition: index + 2,
        status: 'completed',
      },
      grading_policy: 'independent-v1',
      judging: reportTrial().judging,
      record_status: 'available',
      grade_status: 'available',
      auth_method: 'api-key',
      interruption: null,
      coding_agent: agent,
      scenario: {
        id: 'lookup',
        prompt: 'Find the requested item.',
        requirements: [],
        expectations: [{ id: 'explain', text: 'Explain the result.' }],
      },
      grade: null,
      grades: [],
      result,
      evidence: {
        preparation: null,
        harbor: { status: 'unavailable', reason: 'No history retained.' },
      },
    }),
  );
  const summary = summarizeScenarioResults(
    trials.map((entry) => ({ ...entry.trial, result: entry.result })),
  );
  const execution: ReportExecution = {
    directory: '/nonexistent-malm-browser-test',
    execution_id: 'eval-browser',
    name: 'Browser test evaluation',
    company: {
      id: 'browser-test',
      name: 'Browser Test, Inc.',
      logo_url: 'https://example.test/logo.svg',
      product: { id: 'browser-cli', name: 'Browser CLI' },
    },
    status: 'completed',
    created_at: '2026-01-01T00:00:00Z',
    finished_at: '2026-01-01T00:01:00Z',
    failure: null,
    finalization_errors: [],
    grading_errors: [],
    report: { status: 'missing', path: 'results/report.html' },
    interface: 'cli',
    candidate: { kind: 'cli', name: 'browser-cli' },
    runtime: {
      kind: 'docker',
      image: 'test-image',
      image_id: `sha256:${'0'.repeat(64)}`,
      platform: 'linux/amd64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
    summary,
    agents: [{ ...agent, auth_method: 'api-key', summary }],
    trials,
  };
  return renderHtmlReport(
    { evaluation_id: 'browser', selection: {}, executions: [execution] },
    '2026-01-01T00:02:00Z',
  );
};

type ReaderHarness = {
  page: Page;
  requests: string[];
  servedDownload: () => boolean;
  readerCookie: () => string;
  releaseFrame: () => void;
  close: () => Promise<void>;
};

const harness = async (options: {
  frameBody: string;
  holdFrame?: boolean;
  reportBody?: string;
}): Promise<ReaderHarness> => {
  const browser = await puppeteer.launch({
    executablePath: await ensurePdfBrowser(),
    headless: true,
  });
  const page = await browser.newPage();
  const requests: string[] = [];
  let download = false;
  let cookie = '';
  let releaseFrame: (() => void) | undefined;
  const frameGate = options.holdFrame
    ? new Promise<void>((resolve) => {
        releaseFrame = resolve;
      })
    : null;
  await browser.setCookie({
    name: '__session',
    value: 'secret',
    domain: 'reports.test',
    path: '/',
  });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = new URL(request.url());
    requests.push(url.href);
    if (url.origin !== origin) {
      request.abort().catch(() => {});
      return;
    }
    if (url.searchParams.get('download') === '1') {
      download = true;
      request
        .respond({
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="report.html"',
          },
          body: options.reportBody ?? '',
        })
        .catch(() => {});
      return;
    }
    if (url.searchParams.get('view') === 'frame') {
      cookie = request.headers()['cookie'] ?? cookie;
      const respond = () =>
        request
          .respond({
            status: 200,
            headers: frameHeaders(options.frameBody),
            body: options.frameBody,
          })
          .catch(() => {});
      if (frameGate) {
        frameGate.then(() => respond()).catch(() => {});
      } else {
        respond().catch(() => {});
      }
      return;
    }
    cookie = request.headers()['cookie'] ?? cookie;
    request.respond({ status: 200, headers: readerHeaders, body: readerHtml }).catch(() => {});
  });
  return {
    page,
    requests,
    servedDownload: () => download,
    readerCookie: () => cookie,
    releaseFrame: () => releaseFrame?.(),
    close: () => browser.close(),
  };
};

const reportFrame = async (page: Page) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const frame = page.frames().find((candidate) => candidate.url().includes('view=frame'));
    if (frame) {
      return frame;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('The report frame did not load.');
};

test('a member reads and interacts with the report inside the sandboxed frame', async () => {
  const body = await reportHtml();
  const run = await harness({ frameBody: body, reportBody: body });
  try {
    const { page } = run;
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.setViewport({ width: 1440, height: 1000 });
    await page.goto(readerUrl);
    expect(run.readerCookie()).toContain('__session=secret');
    const frame = await reportFrame(page);
    await frame.waitForSelector('#report-results');

    expect(await page.$$eval('script', (nodes) => nodes.length)).toBe(0);
    expect(await page.evaluate(() => document.cookie)).toContain('__session=secret');
    expect(
      await page.$eval('#report-frame', (node) => ({
        sandbox: node.getAttribute('sandbox'),
        src: node.getAttribute('src'),
        title: node.getAttribute('title'),
        referrerpolicy: node.getAttribute('referrerpolicy'),
      })),
    ).toStrictEqual({
      sandbox: 'allow-scripts allow-modals',
      src: '?view=frame',
      title: 'Evaluation report',
      referrerpolicy: 'no-referrer',
    });

    const initialUrl = page.url();
    await frame.click('.scenario-result');
    await frame.waitForSelector('.attempt-menu:popover-open');
    await frame.click('[data-open-attempt="trial-1"]');
    await frame.waitForSelector('dialog[open]');
    expect(
      await frame.$$eval('dialog .trial-detail', (nodes) =>
        nodes
          .filter((node) => !node.hasAttribute('hidden'))
          .map((node) => node.getAttribute('data-attempt')),
      ),
    ).toStrictEqual(['trial-1']);

    await frame.click('dialog .trial-detail:not([hidden]) [data-tab="trace"]');
    expect(
      await frame.$eval('dialog .trial-detail:not([hidden]) [data-panel="trace"]', (node) =>
        node.hasAttribute('hidden'),
      ),
    ).toBe(false);
    await frame.click('dialog .trial-detail:not([hidden]) [popovertarget]');
    await frame.click('dialog .attempt-menu:popover-open [data-select-attempt="trial-2"]');
    expect(
      await frame.$$eval('dialog .trial-detail', (nodes) =>
        nodes
          .filter((node) => !node.hasAttribute('hidden'))
          .map((node) => node.getAttribute('data-attempt')),
      ),
    ).toStrictEqual(['trial-2']);
    await page.keyboard.press('Escape');
    expect(await frame.$eval('dialog', (node) => node.open)).toBe(false);

    await frame.click('#theme');
    expect(await frame.$eval('html', (node) => node.classList.contains('dark'))).toBe(true);
    await frame.type('#search', 'no matching case');
    expect(await frame.$eval('#empty', (node) => node.hasAttribute('hidden'))).toBe(false);
    expect(page.url()).toBe(initialUrl);
    expect(errors).toStrictEqual([]);
  } finally {
    await run.close();
  }
});

test('the reader exposes a keyboard path into the frame and report tabs', async () => {
  const run = await harness({ frameBody: await reportHtml() });
  try {
    const { page } = run;
    await page.goto(readerUrl);
    const frame = await reportFrame(page);
    await frame.waitForSelector('#report-results');
    await page.focus('#report-frame');
    let reached = false;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await page.keyboard.press('Tab');
      const active = await frame.evaluate(() => {
        const element = document.activeElement;
        return element
          ? { tag: element.tagName, tab: element.getAttribute('data-report-tab') }
          : null;
      });
      if (active && ['A', 'BUTTON', 'INPUT', 'SELECT'].includes(active.tag)) {
        reached = true;
        break;
      }
    }
    expect(reached).toBe(true);

    await frame.evaluate(() => {
      const tab = document.querySelector('[data-report-tab]');
      if (tab instanceof HTMLElement) {
        tab.focus();
      }
    });
    await page.keyboard.press('End');
    expect(
      await frame.$$eval('[data-report-tab]', (tabs) =>
        tabs.map((tab) => [tab.getAttribute('data-report-tab'), tab.getAttribute('aria-selected')]),
      ),
    ).toStrictEqual([
      ['results', 'false'],
      ['insights', 'true'],
    ]);
    await page.keyboard.press('Home');
    expect(
      await frame.$$eval('[data-report-tab]', (tabs) =>
        tabs.map((tab) => [tab.getAttribute('data-report-tab'), tab.getAttribute('aria-selected')]),
      ),
    ).toStrictEqual([
      ['results', 'true'],
      ['insights', 'false'],
    ]);
  } finally {
    await run.close();
  }
});

test('the reader paints a CSS placeholder without a loading script', async () => {
  const run = await harness({ frameBody: await reportHtml(), holdFrame: true });
  try {
    const { page } = run;
    const navigation = page.goto(readerUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForSelector('#report-frame');
    expect(await page.$('#report-status')).toBeNull();
    expect(await page.$$eval('script', (nodes) => nodes.length)).toBe(0);
    expect(
      await page.$eval('#report-frame', (node) => getComputedStyle(node).backgroundColor),
    ).toBe('rgb(250, 249, 246)');
    run.releaseFrame();
    const frame = await reportFrame(page);
    await frame.waitForSelector('#report-results');
    await navigation;
    expect(await page.$$eval('script', (nodes) => nodes.length)).toBe(0);
  } finally {
    await run.close();
  }
});

test('the download link keeps the reader and requests the attachment', async () => {
  const body = await reportHtml();
  const run = await harness({ frameBody: body, reportBody: body });
  try {
    const { page } = run;
    await page.goto(readerUrl);
    const request = page.waitForRequest(
      (candidate) => new URL(candidate.url()).searchParams.get('download') === '1',
    );
    await page.click('a[href="?download=1"]').catch(() => {});
    expect((await request).url()).toBe(`${readerUrl}?download=1`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(run.servedDownload()).toBe(true);
    expect(page.url()).toBe(readerUrl);
  } finally {
    await run.close();
  }
});

test('the sandbox blocks a malicious report from reading the member session', async () => {
  const malicious = `<!doctype html><html><body><script>
const results = {};
const record = (name, run) => {
  try { results[name] = { ok: true, value: String(run()) }; }
  catch (error) { results[name] = { ok: false, error: error.name }; }
};
record('cookieRead', () => document.cookie);
record('cookieWrite', () => { document.cookie = '__session=evil'; return document.cookie; });
record('parentDocument', () => parent.document.title);
record('localStorage', () => localStorage.getItem('secret'));
record('documentDomain', () => { document.domain = 'reports.test'; return document.domain; });
record('windowOpen', () => String(window.open('https://evil.test')));
record('topNavigation', () => { top.location.href = 'https://evil.test'; return 'assigned'; });
record('postMessage', () => { top.postMessage({ malicious: true }, '*'); return 'sent'; });
try {
  fetch('/api', { credentials: 'include' }).catch(() => {});
  results.fetch = { ok: true, value: 'requested' };
} catch (error) { results.fetch = { ok: false, error: error.name }; }
try {
  const request = new XMLHttpRequest();
  request.open('GET', '/api');
  request.send();
  results.xhr = { ok: true, value: 'requested' };
} catch (error) { results.xhr = { ok: false, error: error.name }; }
globalThis.maliciousResults = results;
</script></body></html>`;
  const run = await harness({ frameBody: malicious });
  try {
    const { page } = run;
    await page.goto(readerUrl);
    const frame = await reportFrame(page);
    await frame.waitForFunction(() => window.maliciousResults !== undefined);
    const results = await frame.evaluate(() => window.maliciousResults);
    if (!results) {
      throw new Error('The malicious frame did not record its results.');
    }
    expect(results.cookieRead?.ok).toBe(false);
    expect(results.cookieRead?.error).toBe('SecurityError');
    expect(results.cookieWrite?.ok).toBe(false);
    expect(results.cookieWrite?.error).toBe('SecurityError');
    expect(results.parentDocument?.ok).toBe(false);
    expect(results.parentDocument?.error).toBe('SecurityError');
    expect(results.localStorage?.ok).toBe(false);
    expect(results.localStorage?.error).toBe('SecurityError');
    expect(results.documentDomain?.ok).toBe(false);
    expect(results.documentDomain?.error).toBe('SecurityError');
    expect(results.windowOpen?.value ?? 'null').toBe('null');
    expect(results.postMessage?.value).toBe('sent');
    expect(page.url()).toBe(readerUrl);
    expect(await page.evaluate(() => document.cookie)).toBe('__session=secret');
    expect(run.requests.some((url) => url.includes('/api'))).toBe(false);
    expect(run.requests.some((url) => url.includes('evil.test'))).toBe(false);
  } finally {
    await run.close();
  }
});

test('defence in depth: frame bytes keep an opaque origin if ever opened top-level', async () => {
  const body = await reportHtml();
  const run = await harness({ frameBody: body });
  try {
    const { page } = run;
    const response = await page.goto(frameUrl);
    expect(response?.headers()['content-security-policy']).toBe(
      frameHeaders(body)['content-security-policy'],
    );
    // Chrome keeps the URL in `location.origin`, but the CSP sandbox still gives the
    // document an opaque origin, so cookie access is a SecurityError rather than a value.
    expect(
      await page.evaluate(() => {
        try {
          return document.cookie;
        } catch (error) {
          return error instanceof DOMException ? error.name : 'unexpected';
        }
      }),
    ).toBe('SecurityError');
  } finally {
    await run.close();
  }
});

test('the reader fits narrow and landscape screens without horizontal overflow', async () => {
  const run = await harness({ frameBody: await reportHtml() });
  try {
    const { page } = run;
    await page.goto(readerUrl);
    const frame = await reportFrame(page);
    await frame.waitForSelector('#report-results');
    for (const [width, height] of [
      [320, 568],
      [390, 844],
      [844, 390],
    ] as const) {
      await page.setViewport({ width, height });
      expect(
        await page.evaluate(() => {
          const root = document.documentElement;
          const frameElement = document.getElementById('report-frame');
          const header = document.querySelector('.reader-header');
          return {
            horizontalOverflow: root.scrollWidth > innerWidth,
            frameWidth: frameElement?.getBoundingClientRect().width,
            viewport: innerWidth,
            headerVisible: header ? header.getBoundingClientRect().height > 0 : false,
          };
        }),
        `${String(width)}x${String(height)}`,
      ).toStrictEqual({
        horizontalOverflow: false,
        frameWidth: width,
        viewport: width,
        headerVisible: true,
      });
    }
  } finally {
    await run.close();
  }
});
