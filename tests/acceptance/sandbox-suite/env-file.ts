/**
 * The suite reads only its own three key names, from the environment first and
 * the repo `.env` second. Values stay in memory: they are passed to the one
 * command that needs them and never printed.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { suiteKeyNames, type SuiteKeyName } from './suite.ts';

export type SuiteKeys = Partial<Record<SuiteKeyName, string>>;

const unquote = (value: string): string => {
  if (value.length < 2) {
    return value;
  }
  const first = value.at(0);
  const last = value.at(-1);
  if ((first === '"' || first === "'") && last === first) {
    return value.slice(1, -1);
  }
  return value;
};

/** An unquoted value drops a whitespace-prefixed `#` comment; a quoted one keeps everything. */
const valueOf = (raw: string): string => {
  const quoted = unquote(raw);
  if (quoted !== raw) {
    return quoted;
  }
  const comment = raw.search(/(^|\s)#/u);
  return unquote(comment === -1 ? raw : raw.slice(0, comment).trimEnd());
};

/** Parse `KEY=value` lines, keeping only the requested names. Last assignment wins. */
export const parseEnvFile = (
  contents: string,
  names: readonly string[],
): Readonly<Record<string, string>> => {
  const wanted = new Set(names);
  const values: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const assignment = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;
    const equals = assignment.indexOf('=');
    if (equals <= 0) {
      continue;
    }
    const name = assignment.slice(0, equals).trim();
    if (wanted.has(name)) {
      values[name] = valueOf(assignment.slice(equals + 1).trim());
    }
  }
  return values;
};

const readEnvFile = async (
  path: string,
  names: readonly string[],
): Promise<Readonly<Record<string, string>>> => {
  if (!existsSync(path)) {
    return {};
  }
  return parseEnvFile(await readFile(path, 'utf8'), names);
};

/** Environment variables win over the repo `.env`; an absent file is not an error. */
export const resolveSuiteKeys = async (
  repoRoot: string,
  environment: NodeJS.ProcessEnv,
): Promise<SuiteKeys> => {
  const fromFile = await readEnvFile(join(repoRoot, '.env'), suiteKeyNames);
  const keys: SuiteKeys = {};
  for (const name of suiteKeyNames) {
    const fromEnvironment = environment[name];
    const value =
      fromEnvironment === undefined || fromEnvironment === '' ? fromFile[name] : fromEnvironment;
    if (value !== undefined && value !== '') {
      keys[name] = value;
    }
  }
  return keys;
};
