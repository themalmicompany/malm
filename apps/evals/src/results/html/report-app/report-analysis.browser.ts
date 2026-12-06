/// <reference lib="dom" />

import { expect } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import type { Page } from 'puppeteer-core';
import { controllerExecutionSummarySchema } from '@malm/eval-contracts';
import { renderBundleAnalysis } from '../../analysis/bundles/report.ts';
import { renderHtmlReport } from '../render-html-report.ts';
import type { ReportExecution } from '../state/html-format.ts';
import { analysisPreview } from '../fixtures/render-analysis.fixture.ts';

/** Exercise saved analysis as an offline exported report, including exact evidence and print. */
export const verifyAnalysisTabs = async (page: Page, execution: ReportExecution) => {
  const enhanced = analysisPreview(execution);
  const preview = process.env['MALM_REPORT_PREVIEW_DIR'];
  const directory = preview ?? (await mkdtemp(join(tmpdir(), 'malm-report-views-')));
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'report.html');
  try {
    await writeFile(
      path,
      await renderHtmlReport(
        {
          evaluation_id: 'browser',
          selection: {},
          executions: [enhanced],
        },
        '2026-10-30T00:00:00.000Z',
      ),
    );
    await page.setViewport({ width: 1440, height: 1000 });
    await page.goto(pathToFileURL(path).href);
    expect(
      await page.$$eval('[data-report-tab]', (nodes) => nodes.map((node) => node.textContent)),
    ).toStrictEqual(['Results', 'Insights']);
    await page.click('[data-report-tab="insights"]');
    expect(
      await page.$eval('#report-insights', (node) => node.hasAttribute('hidden')),
    ).toStrictEqual(false);
    expect(
      await page.$$eval('#finding-F1 .analysis-pair h3', (nodes) =>
        nodes.map((node) => node.textContent.replace(/\s+/gu, ' ').trim()),
      ),
    ).toStrictEqual(['What happened', 'Hypothesis Untested']);
    expect(
      await page.$$eval('#finding-F2 .analysis-observation .analysis-status', (nodes) =>
        nodes.map((node) => node.textContent),
      ),
    ).toStrictEqual(['Includes unverified agent reports']);
    expect(
      await page.$$eval('#report-insights .analysis-observation', (nodes) =>
        nodes.map((node) => node.classList.contains('analysis-problem')),
      ),
    ).toStrictEqual([true, true, false]);
    expect(
      await page.$eval('#finding-F3 .analysis-no-proposal', (node) => node.textContent),
    ).toMatch(/No supported change suggested/u);
    expect(
      await page.$eval('#finding-F3 .analysis-status', (node) => node.textContent),
    ).toStrictEqual('Unverified report');
    expect(
      await page.$eval('#report-insights .analysis-notice', (node) => node.textContent),
    ).toMatch(/Synthetic design preview/u);
    expect(
      await page.$eval('.analysis-evidence', (node) => node.hasAttribute('open')),
    ).toStrictEqual(false);
    expect(
      await page.$$eval('.analysis-next-step', (nodes) =>
        nodes.map((node) => ({
          id: node.id,
          title: node.querySelector('h4')?.textContent,
          paragraphs: Array.from(node.querySelectorAll('p'), (paragraph) => paragraph.textContent),
        })),
      ),
    ).toStrictEqual(
      enhanced.analysis?.result?.output?.recommendations.map((item) => ({
        id: `recommendation-${item.id}`,
        title: item.title,
        paragraphs: [item.proposed_change, `How to test ${item.validation}`],
      })),
    );
    await page.click('#finding-F1 .analysis-evidence summary');
    await page.click('#finding-F1 [data-analysis-evidence]');
    expect(
      await page.$$eval('dialog .trial-detail:not([hidden])', (nodes) =>
        nodes.map((node) => node.getAttribute('data-attempt')),
      ),
    ).toStrictEqual([execution.trials[1]?.trial.trial_id]);
    expect(await page.$eval('dialog .analysis-source', (node) => node.textContent)).toMatch(
      /Synthetic source/u,
    );
    expect(await page.evaluate('window.analysisCanary')).toStrictEqual(undefined);
    await page.keyboard.press('Escape');
    await page.click('#finding-F1 .analysis-evidence summary');
    await page.click('[data-report-tab="results"]');
    expect(
      await page.$eval('[data-report-tab="results"]', (node) => node.getAttribute('aria-selected')),
    ).toStrictEqual('true');
    await page.evaluate('history.back()');
    await page.waitForFunction(
      'document.querySelector("[data-report-tab=insights]").getAttribute("aria-selected") === "true"',
    );
    await page.click('[data-report-tab="insights"]');
    await page.keyboard.press('ArrowRight');
    expect(
      await page.$eval('[data-report-tab="results"]', (node) => node.getAttribute('aria-selected')),
    ).toStrictEqual('true');
    await page.keyboard.press('ArrowLeft');
    expect(
      await page.$eval('[data-report-tab="insights"]', (node) =>
        node.getAttribute('aria-selected'),
      ),
    ).toStrictEqual('true');
    for (const [width, height] of [
      [1440, 1000],
      [1024, 768],
      [768, 1024],
      [390, 844],
      [320, 568],
    ] as const) {
      await page.setViewport({ width, height });
      for (const view of ['results', 'insights']) {
        await page.click(`[data-report-tab="${view}"]`);
        if (view !== 'results') {
          await page.$eval(`#report-${view}`, (node) => {
            node.scrollTop = 0;
          });
          expect(
            await page.$eval(`#report-${view}`, (node) => node.scrollWidth > node.clientWidth),
          ).toStrictEqual(false);
          expect.assert(
            await page.$$eval('.analysis-pair > section', (cells) =>
              cells.every((cell) => {
                const last = cell.lastElementChild;
                return (
                  !last ||
                  last.getBoundingClientRect().bottom <= cell.getBoundingClientRect().bottom + 1
                );
              }),
            ),
          );
        }
        expect(
          await page.evaluate('document.documentElement.scrollWidth > innerWidth'),
        ).toStrictEqual(false);
        if (preview && [1440, 390].some((item) => item === width)) {
          await page.screenshot({ path: join(directory, `${view}-${String(width)}.png`) });
        }
      }
    }
    await page.click('#theme');
    if (preview) {
      await page.screenshot({ path: join(directory, 'insights-dark-mobile.png') });
      await page.setViewport({ width: 1440, height: 1000 });
      await page.click('[data-report-tab="insights"]');
      await page.screenshot({ path: join(directory, 'insights-dark.png') });
    }
    await page.click('[data-report-tab="insights"]');
    await page.click('#finding-F1 .analysis-evidence summary');
    await page.click('#finding-F1 [data-analysis-evidence]');
    const deepLink = page.url();
    await page.reload();
    expect(page.url()).toStrictEqual(deepLink);
    expect(await page.$eval('#result-detail', (node) => node.hasAttribute('open'))).toStrictEqual(
      true,
    );
    await page.keyboard.press('Escape');
    await page.click('#finding-F1 .analysis-evidence summary');
    expect(
      await page.$$eval('.analysis-evidence', (nodes) =>
        nodes.map((node) => node.hasAttribute('open')),
      ),
    ).toStrictEqual([true, false, false]);
    await page.evaluate('globalThis.prepareMalmPrint()');
    await page.emulateMediaType('print');
    expect(
      await page.$$eval('[data-report-panel]', (nodes) =>
        nodes.map((node) => getComputedStyle(node).display !== 'none'),
      ),
    ).toStrictEqual([true, true]);
    expect(
      await page.$$eval('.analysis-evidence', (nodes) =>
        nodes.map((node) => node.hasAttribute('open')),
      ),
    ).toStrictEqual([true, true, true]);
    const pdf = await page.pdf({ format: 'A4', landscape: true });
    expect.assert(pdf.length > 1000);
    if (preview) {
      await writeFile(join(directory, 'report.pdf'), pdf);
    }
    await page.emulateMediaType('screen');
    await page.evaluate('dispatchEvent(new Event("afterprint"))');
    expect(
      await page.$$eval('.analysis-evidence', (nodes) =>
        nodes.map((node) => node.hasAttribute('open')),
      ),
    ).toStrictEqual([true, false, false]);
    const saved = enhanced.analysis?.result;
    expect.assert(saved);
    const id = '10000000-0000-4000-8000-000000000001';
    const summary = controllerExecutionSummarySchema.parse({
      org_id: id,
      evaluation_id: id,
      execution_id: id,
      request_id: id,
      controller_id: id,
      action_revision: 1,
      protocol: 'controller_execution_checkpoint_v1',
      sequence: 1,
      status: 'completed',
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
      preparation_sha256: null,
      selection_sha256: 'c'.repeat(64),
      progress: {
        total: 3,
        queued: 0,
        preparing: 0,
        running: 0,
        finalizing: 0,
        stopping: 0,
        completed: 3,
        failed: 0,
        cancelled: 0,
        unknown: 0,
        retained: 0,
      },
      result_entries: 3,
      result_pages: { key: 'fixture/pages', bytes: 100, sha256: 'd'.repeat(64) },
      redaction_checked: true,
      grading: { total: 3, passed: 1, failed: 1, incomplete: 1 },
    });
    const cloudPath = join(directory, 'cloud-report.html');
    await writeFile(cloudPath, await renderBundleAnalysis(saved, summary));
    await page.goto(pathToFileURL(cloudPath).href);
    await page.setViewport({ width: 390, height: 844 });
    expect(
      await page.$$eval('#report-results tbody tr', (rows) => rows.map((row) => row.textContent)),
    ).toStrictEqual(['completed3', 'failed0', 'cancelled0', 'unknown0']);
    expect(await page.$eval('#report-results', (node) => node.textContent)).toContain(
      'Verified grades: 1 passed, 1 failed, 1 incomplete.',
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.click('[data-report-tab="insights"]');
    expect(await page.$$eval('.analysis-finding', (nodes) => nodes.length)).toBe(3);
    expect(await page.evaluate('window.analysisCanary')).toBeUndefined();
    await page.evaluate('globalThis.prepareMalmPrint()');
    const cloudPdf = await page.pdf({ format: 'A4' });
    expect(cloudPdf.length).toBeGreaterThan(1000);
    if (preview) {
      await writeFile(join(directory, 'cloud-report.pdf'), cloudPdf);
      await page.setViewport({ width: 1440, height: 1000 });
      await page.screenshot({ path: join(directory, 'cloud-insights.png'), fullPage: true });
    }
  } finally {
    if (!preview) {
      await rm(directory, { recursive: true, force: true });
    }
  }
};
