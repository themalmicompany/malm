import { readFile } from 'node:fs/promises';

// The docs own the "Copy prompt" setup prompt. The malm-on-malm eval pastes it word for word, so
// it derives it from the docs file instead of keeping its own copy.
export const docsPrompts = async (): Promise<Record<string, string>> => {
  // A JSX template literal: escaped characters such as \` belong to the text, not its end.
  const prompt = /const prompt = `((?:\\[\s\S]|[^\\`])*)`/u
    .exec(await readFile('docs/site/snippets/copy-agent-prompt.jsx', 'utf8'))?.[1]
    ?.replaceAll('\\`', '`');
  if (prompt === undefined) {
    throw new Error(
      'The copy-agent-prompt snippet changed shape; update tests/acceptance/malm-on-malm.',
    );
  }
  return { 'onboarding-snippet': prompt };
};
