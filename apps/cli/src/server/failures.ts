import { CliError, type CliErrorCode } from '../errors.ts';
import type { z } from 'zod';
import type { processResultSchema } from './server.schema.ts';

const maximumStderrLines = 40;
const ansiEscape = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'gu');

/** One stable CLI failure for every server command. */
export const serverError = (
  code: CliErrorCode,
  message: string,
  hint: string,
  details?: Record<string, string | number | boolean>,
): CliError => new CliError({ code, message, hint, ...(details ? { details } : {}) });

/** Strip terminal escapes and secret-looking values, then keep a bounded tail. */
export const redactToolOutput = (text: string): string =>
  text
    .replace(ansiEscape, '')
    .replace(
      /((?:token|password|secret|api[_-]?key|authorization)\s*[=:]\s*)\S+/giu,
      '$1[redacted]',
    )
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-maximumStderrLines)
    .join('\n')
    .trim();

/** Fail a tool call with its stable code, keeping a redacted stderr tail. */
export const required = (
  result: z.infer<typeof processResultSchema>,
  code: CliErrorCode,
  message: string,
  hint: string,
  details?: Record<string, string | number | boolean>,
): z.infer<typeof processResultSchema> => {
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    throw serverError(code, message, hint, { ...details, ...(stderr ? { stderr } : {}) });
  }
  return result;
};
