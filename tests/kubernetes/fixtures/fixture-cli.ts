#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

if (process.argv[2] !== 'get') {
  console.error('Usage: fixture-cli get [--output PATH]');
  process.exit(2);
}
const result = `${JSON.stringify({ value: 42 })}\n`;
const output = process.argv.indexOf('--output');
if (output !== -1) {
  const path = process.argv[output + 1];
  if (!path) {
    throw new Error('The output path is required.');
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, result);
}
process.stdout.write(result);
