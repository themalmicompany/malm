import { readdirSync, readFileSync } from 'node:fs';
import { codexVersion } from '@malm/eval-contracts';
import { expect, test } from 'vitest';

const directory = new URL('./', import.meta.url);

// A pinned-version bump needs a body captured from the new Codex, not a renamed old one.
test('the captured Codex body fixture is for the pinned Codex version', () => {
  const fixtures = readdirSync(directory).filter((name) => /^codex-.*-body\.ts$/u.test(name));
  expect(fixtures).toStrictEqual([`codex-${codexVersion}-body.ts`]);
  const header = readFileSync(new URL(fixtures[0] ?? '', directory), 'utf8').split('\n')[0];
  expect(header).toContain(`Codex ${codexVersion}`);
});
