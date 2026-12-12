import { expect, test } from 'vitest';
const has = (config: unknown) => hasStarterPlaceholders(JSON.stringify(config));
import { cliStarter, evaluationStarter, hasStarterPlaceholders } from './starter.ts';

test('both starters count as unedited, and replacing the placeholders clears it', () => {
  expect(has(evaluationStarter)).toBe(true);
  expect(has(cliStarter({ package: 'semver', version: '7.8.6' }))).toBe(true);
  const [scenario] = evaluationStarter.scenarios;
  const prompt = { ...evaluationStarter, scenarios: [{ ...scenario, prompt: 'Look up order 1.' }] };
  expect(has(prompt)).toBe(true); // your-tool is still there
  const edited = {
    ...prompt,
    scenarios: [{ ...scenario, prompt: 'Look up order 1.', requirements: [] }],
  };
  expect(has(edited)).toBe(false);
});
