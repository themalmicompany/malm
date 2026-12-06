import { expect } from 'vitest';
import type { Page } from 'puppeteer-core';

export const verifyRerunCopy = async (page: Page) => {
  const rerunButton = 'dialog .trial-detail:not([hidden]) [data-copy-rerun]';
  const command =
    "malm execution rerun --evaluation 'browser' --execution 'eval-browser' --trial 'trial-0' --trial 'trial-1' --trial 'trial-2'";
  expect(await page.$eval(rerunButton, (node) => node.getAttribute('data-copy-rerun') ?? '')).toBe(
    command,
  );
  expect(
    await page.$eval(
      'dialog .trial-detail:not([hidden]) .rerun-action code',
      (node) => node.hidden,
    ),
  ).toBe(true);
  await page.evaluate(
    "document.execCommand = () => false; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })",
  );
  await page.click(rerunButton);
  expect(
    await page.$eval(
      'dialog .trial-detail:not([hidden]) .rerun-action [role="status"]',
      (node) => node.textContent,
    ),
  ).toStrictEqual('Copy this command:');
  expect(
    await page.$eval(
      'dialog .trial-detail:not([hidden]) .rerun-action code',
      (node) => node.hidden,
    ),
  ).toBe(false);
  await page.evaluate(
    "Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { globalThis.copiedRerunCommand = text; } } })",
  );
  await page.click(rerunButton);
  await page.waitForFunction(
    'document.querySelector(\'dialog .trial-detail:not([hidden]) .rerun-action [role="status"]\').textContent === "Command copied."',
  );
  expect(
    await page.$eval(
      'dialog .trial-detail:not([hidden]) .rerun-action code',
      (node) => node.hidden,
    ),
  ).toBe(true);
  expect(String(await page.evaluate('globalThis.copiedRerunCommand'))).toBe(command);
};
