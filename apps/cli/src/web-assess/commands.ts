import type { WebGradeReport } from './grade/index.ts';
import type { Command } from 'commander';

import { printResult, type OutputMode } from '../presentation.ts';

const COLUMN_WIDTHS = [10, 23, 36, 36];

const wrap = (value: string, width: number): string[] => {
  const words = value.split(/\s+/u);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    if (line.length === 0) {
      line = word;
      continue;
    }
    if (line.length + word.length + 1 <= width) {
      line += ` ${word}`;
      continue;
    }
    lines.push(line);
    line = word;
  }
  if (line) {
    lines.push(line);
  }
  return lines;
};

const tableRows = (values: string[]): string[] => {
  const cells = values.map((value, index) => wrap(value, COLUMN_WIDTHS[index] ?? value.length));
  const height = Math.max(...cells.map((cell) => cell.length));
  return Array.from(
    { length: height },
    (_, row) =>
      `| ${cells.map((cell, index) => (cell[row] ?? '').padEnd(COLUMN_WIDTHS[index] ?? 0)).join(' | ')} |`,
  );
};

const checkRows = (report: WebGradeReport): string[] => {
  return report.categories.flatMap((category) => [
    `\n${category.id === 'discoverability' ? 'Discoverability' : 'Usability'}`,
    ...tableRows(['Status', 'Grade check', 'Why', 'Fix suggestion']),
    `| ${COLUMN_WIDTHS.map((width) => '-'.repeat(width)).join(' | ')} |`,
    ...category.checks.flatMap((item) =>
      tableRows([item.outcome.toUpperCase(), item.grade_check, item.why, item.fix_suggestion]),
    ),
  ]);
};

const printWebGrade = (report: WebGradeReport, mode: OutputMode): void => {
  if (mode === 'json') {
    printResult(report, mode, {
      title: 'Web grade',
      next: 'Fix failed checks, then grade the page again.',
    });
    return;
  }
  process.stdout.write(
    [`Web grade: ${report.target.final_url}`, ...checkRows(report), ''].join('\n'),
  );
};

export const registerWebGradeCommands = (program: Command, mode: () => OutputMode): void => {
  program
    // Hidden until it works against the local server.
    .command('web', { hidden: true })
    .description('Assess a Web page through local HTTP observations')
    .command('assess')
    .description('Assess agent resource discoverability and usability')
    .argument('<url>', 'HTTP(S) URL to assess')
    .action(async (url: string) => {
      const { assessWeb } = await import('./grade/index.ts');
      printWebGrade(await assessWeb(url), mode());
    });
};
