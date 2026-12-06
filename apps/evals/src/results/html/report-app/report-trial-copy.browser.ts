import { expect } from 'vitest';
import type { Page } from 'puppeteer-core';

export const verifyTrialPicker = async (page: Page) => {
  await page.click('.scenario-result');
  await page.waitForSelector('.attempt-menu:popover-open');
  expect(
    await page.$eval('.attempt-menu:popover-open', (node) => ({
      label: node.getAttribute('aria-label'),
      trials: [...node.querySelectorAll('button span:first-child')].map((item) => item.textContent),
    })),
  ).toStrictEqual({ label: 'Choose trial', trials: ['Trial 2', 'Trial 3', 'Trial 4'] });
  expect.assert(
    await page.evaluate(
      'document.querySelector(".attempt-menu:popover-open").getBoundingClientRect().bottom <= innerHeight',
    ),
  );
  await page.click('[data-open-attempt="trial-1"]');
  await page.waitForSelector('dialog[open]');
  expect(
    await page.$eval('dialog .trial-detail:not([hidden]) .attempt-picker button', (node) =>
      node.getAttribute('aria-label'),
    ),
  ).toBe('Choose trial, current trial 3');
};
