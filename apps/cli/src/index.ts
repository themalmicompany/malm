#!/usr/bin/env node
import { CommanderError } from 'commander';
import { outputMode, printError } from './presentation.ts';
import { createCli, commandInputError } from './cli.ts';
import { fileURLToPath } from 'node:url';

const program = createCli(fileURLToPath(new URL('../', import.meta.url)));
await program.parseAsync(process.argv).catch((error: Error) => {
  if (error instanceof CommanderError && error.exitCode === 0) {
    return;
  }
  printError(
    error instanceof CommanderError ? commandInputError(program, error) : error,
    outputMode(process.argv.includes('--json')),
  );
});
