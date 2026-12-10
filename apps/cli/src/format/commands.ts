import { resolve } from 'node:path';

import { cliErrors } from '../errors.ts';
import { formatWorkflowJson } from '../json.ts';
import type { Command } from 'commander';

import { printResult, type OutputMode } from '../presentation.ts';

export const registerFormatCommand = (program: Command, mode: () => OutputMode): void => {
  program
    .command('format')
    .description('Format an editable Malm workflow JSON file')
    .argument('<file>', 'Path to eval.json')
    .action(async (file: string) => {
      const path = resolve(file);
      try {
        await formatWorkflowJson(path);
      } catch (error) {
        throw cliErrors.invalidArguments(
          error instanceof SyntaxError
            ? `${file} is not valid JSON.`
            : error instanceof Error
              ? error.message
              : 'The workflow file could not be formatted.',
        );
      }
      printResult({ path, formatted: true }, mode(), {
        title: 'Workflow JSON formatted',
        fields: [['File', path]],
        next: 'Run malm eval setup --config <file> to save the evaluation.',
      });
    });
};
