import { readFile, writeFile } from 'node:fs/promises';
import { isJsonObject, parseJson } from '@malm/contracts';
import { docsPrompts } from './docs-prompts.ts';

// Rewrites the docs-derived scenario prompts in eval.json from the docs. Run after editing a docs prompt.
const path = 'tests/acceptance/malm-on-malm/eval.json';
const config = parseJson(await readFile(path, 'utf8'));
if (!isJsonObject(config) || !Array.isArray(config['scenarios'])) {
  throw new Error(`${path} has no scenarios array.`);
}
const prompts = await docsPrompts();
for (const scenario of config['scenarios']) {
  if (!isJsonObject(scenario) || typeof scenario['id'] !== 'string') {
    continue;
  }
  const prompt = prompts[scenario['id']];
  if (prompt !== undefined) {
    scenario['prompt'] = prompt;
  }
}
await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
