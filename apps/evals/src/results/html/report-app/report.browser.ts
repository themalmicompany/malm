/// <reference lib="dom" />

import { expect, test } from 'vitest';
import puppeteer from 'puppeteer-core';
import { ensurePdfBrowser } from '../../pdf/ensure-pdf-browser.ts';
import { renderHtmlReport } from '../render-html-report.ts';
import { summarizeScenarioResults } from '../../../grading/shared/summarize-scenario-results.ts';
import type { ReportTrial, ReportExecution } from '../state/html-format.ts';
import { verifyRerunCopy } from './report-rerun.browser.ts';
import { verifyTrialPicker } from './report-trial-copy.browser.ts';
import { trial as reportTrial } from '../fixtures/render-trial-summary.fixture.ts';
import { verifyAnalysisTabs } from './report-analysis.browser.ts';

test('report navigation, repetitions, tooltips, themes and print work in Chrome', async () => {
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
  const html = await renderHtmlReport(
    { evaluation_id: 'browser', selection: {}, executions: [execution] },
    '2026-01-01T00:02:00Z',
  );
  const browser = await puppeteer.launch({
    executablePath: await ensurePdfBrowser(),
    headless: true,
  });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.setViewport({ width: 1440, height: 1000 });
    await page.setContent(html);
    await page.setViewport({ width: 1440, height: 600 });
    await page.evaluate(
      'Object.assign(document.querySelector(".scenario-result").style, {position:"fixed", bottom:"4px", left:"400px"})',
    );
    expect(await page.$eval('.result-value', (node) => node.textContent)).toBe('50%1/2 passed');
    expect(
      await page.$eval('.scenario-result', (node) => {
        const value = node.querySelector('.result-value');
        const count = node.querySelector('.result-value small');
        return [node, value, count].map((element) =>
          element ? getComputedStyle(element).color : null,
        );
      }),
    ).toStrictEqual(['rgb(152, 104, 19)', 'rgb(152, 104, 19)', 'rgb(152, 104, 19)']);
    await verifyTrialPicker(page);
    const visible = () =>
      page.$$eval('dialog .trial-detail', (nodes) =>
        nodes
          .filter((node) => !node.hasAttribute('hidden'))
          .map((node) => node.getAttribute('data-attempt')),
      );
    expect(await visible()).toStrictEqual(['trial-1']);
    await verifyRerunCopy(page);

    expect.assert(
      await page.$eval(
        'dialog .trial-detail:not([hidden]) .agent-expectation-review h4',
        (heading) => {
          const label = document.createRange();
          const child = heading.firstChild;
          const symbol = heading.querySelector('.tooltip-trigger .icon');
          if (!child || !symbol) {
            throw new Error('Missing heading text or info icon');
          }
          label.selectNodeContents(child);
          const text = label.getBoundingClientRect();
          const icon = symbol.getBoundingClientRect();
          return Math.abs(text.y + text.height / 2 - icon.y - icon.height / 2) <= 2;
        },
      ),
    );
    await page.click('dialog .trial-detail:not([hidden]) [data-tab="trace"]');
    expect(
      await page.$eval('dialog .trial-detail:not([hidden]) [data-panel="trace"]', (node) =>
        node.hasAttribute('hidden'),
      ),
    ).toBe(false);
    await page.keyboard.press('Home');
    expect(
      await page.$eval('dialog .trial-detail:not([hidden]) [data-panel="feedback"]', (node) =>
        node.hasAttribute('hidden'),
      ),
    ).toBe(false);
    await page.hover('dialog .trial-detail:not([hidden]) [aria-label="About task usage"]');
    expect(
      await page.evaluate(
        'getComputedStyle(document.querySelector(\'dialog .trial-detail:not([hidden]) .task-usage [role="tooltip"]\')).visibility',
      ),
    ).toBe('visible');
    await page.hover('#close-detail');
    expect(
      await page.evaluate(
        'getComputedStyle(document.querySelector(\'dialog .trial-detail:not([hidden]) .task-usage [role="tooltip"]\')).visibility',
      ),
    ).not.toBe('visible');
    for (const label of ['About independent review', 'About interface experience']) {
      const selector = `dialog .trial-detail:not([hidden]) [aria-label="${label}"]`;
      await page.hover(selector);
      expect(
        await page.$eval(selector, (node) => {
          const tip = document.getElementById(node.getAttribute('aria-describedby') ?? '');
          return tip ? getComputedStyle(tip).visibility : null;
        }),
      ).toBe('visible');
      await page.hover('#close-detail');
      expect(
        await page.$eval(selector, (node) => {
          const tip = document.getElementById(node.getAttribute('aria-describedby') ?? '');
          return tip ? getComputedStyle(tip).visibility : null;
        }),
      ).toBe('hidden');
    }
    await page.click('dialog .trial-detail:not([hidden]) [popovertarget]');
    await page.click('dialog .attempt-menu:popover-open [data-select-attempt="trial-2"]');
    expect(await visible()).toStrictEqual(['trial-2']);
    await page.keyboard.press('Escape');
    expect(await page.$eval('dialog', (node) => node.open)).toBe(false);
    await page.type('#search', 'no matching case');
    expect(await page.$eval('#empty', (node) => node.hasAttribute('hidden'))).toBe(false);
    await page.click('#theme');
    expect(await page.$eval('html', (node) => node.classList.contains('dark'))).toBe(true);
    await page.evaluate('globalThis.prepareMalmPrint()');
    await page.emulateMediaType('print');
    expect(
      await page.evaluate(
        '({ result: getComputedStyle(document.querySelector(".scenario-result")).display, heading: getComputedStyle(document.querySelector(".client")).display, rowBreak: getComputedStyle(document.querySelector(".scenario-row")).breakInside })',
      ),
    ).toStrictEqual({ result: 'block', heading: 'block', rowBreak: 'avoid' });
    expect(
      await page.evaluate(
        '({ background: getComputedStyle(document.body).backgroundColor, details: document.querySelectorAll("#print-details .trial-detail").length, visibleRows: Array.from(document.querySelectorAll(".scenario-row")).filter(row => getComputedStyle(row).display !== "none").length })',
      ),
    ).toStrictEqual({ background: 'rgb(250, 249, 246)', details: 0, visibleRows: 1 });
    expect.assert((await page.pdf({ format: 'A4', landscape: true })).length > 1000);
    await page.emulateMediaType('screen');
    const first = trials[0];
    expect.assert(first);
    await page.setContent(
      await renderHtmlReport(
        {
          evaluation_id: 'browser',
          selection: {},
          executions: [
            {
              ...execution,
              trials: Array.from({ length: 11 }, (_, index) => ({
                ...first,
                scenario: { ...first.scenario, id: `case-${String(index)}` },
              })),
            },
          ],
        },
        '2026-01-01T00:02:00Z',
      ),
    );
    expect(
      await page.$eval('#page-size', (node) => {
        const css = getComputedStyle(node);
        return {
          width: css.width,
          height: css.height,
          padding: css.padding,
          fontFamily: css.fontFamily,
          fontSize: css.fontSize,
          appearance: css.appearance,
        };
      }),
    ).toStrictEqual({
      width: '117px',
      height: '34px',
      padding: '8px 44px 8px 12px',
      fontFamily: 'system-ui, sans-serif',
      fontSize: '14px',
      appearance: 'none',
    });
    await page.select('#page-size', '25');
    expect(await page.$eval('select#page-size', (node) => node.value)).toBe('25');
    for (const [width, height] of [
      [1440, 900],
      [1024, 768],
      [768, 1024],
      [390, 844],
      [320, 568],
      [844, 390],
    ] as const) {
      await page.setViewport({ width, height });
      expect(
        await page.evaluate(() => {
          const root = document.documentElement;
          const table = document.querySelector('.table-wrap');
          const footer = document.querySelector('footer');
          if (!table || !footer) {
            throw new Error('Missing report layout');
          }
          return {
            horizontalOverflow: root.scrollWidth > innerWidth,
            verticalOverflow: root.scrollHeight > innerHeight,
            tableVisible: table.clientHeight >= 120,
            footerVisible: footer.getBoundingClientRect().bottom <= innerHeight,
          };
        }),
        `${String(width)}x${String(height)}`,
      ).toStrictEqual({
        horizontalOverflow: false,
        verticalOverflow: false,
        tableVisible: true,
        footerVisible: true,
      });
    }
    await verifyAnalysisTabs(page, execution);
    expect(errors).toStrictEqual([]);
  } finally {
    await browser.close();
  }
});
