// Renders docs/site/llms.txt from docs.json and page frontmatter, so agents get
// our own index instead of Mintlify's generated one. Run with --write to update.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmsConfigSchema, type LlmsGroup as Group } from './links.schema.ts';

const site = fileURLToPath(new URL('../../docs/site', import.meta.url));
const origin = 'https://docs.malmhq.com';

const frontmatter = (page: string, key: string) => {
  const source = readFileSync(join(site, `${page}.mdx`), 'utf8');
  const match = new RegExp(`^${key}:\\s*(['"])(.*)\\1\\s*$`, 'mu').exec(source);
  if (match?.[2] === undefined) {
    throw new Error(`${page}.mdx has no ${key}`);
  }
  return match[2];
};

export const renderLlmsTxt = () => {
  const config = llmsConfigSchema.parse(JSON.parse(readFileSync(join(site, 'docs.json'), 'utf8')));
  const lines = [
    '# Malm evals for AI agents',
    '',
    `> ${config.description}`,
    '',
    '## Agent instructions',
    '',
  ];
  lines.push(...config.markdown.instructions.map((line) => `- ${line}`));
  const visit = (group: Group, depth: number) => {
    lines.push('', `${'#'.repeat(Math.min(2 + depth, 4))} ${group.group}`, '');
    for (const page of group.pages) {
      if (typeof page !== 'string') {
        visit(page, depth + 1);
        continue;
      }
      const title = frontmatter(page, 'title');
      lines.push(`- [${title}](${origin}/${page}.md): ${frontmatter(page, 'description')}`);
    }
  };
  for (const group of config.navigation.groups) {
    visit(group, 0);
  }
  return `${lines.join('\n')}\n`;
};

if (process.argv.includes('--write')) {
  writeFileSync(join(site, 'llms.txt'), renderLlmsTxt());
}
