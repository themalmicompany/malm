import type { z } from 'zod';
import type { CliErrorCode } from './error-codes.ts';
import type { errorDefinitionSchema, errorDetailsSchema } from './errors.schema.ts';

export { cliErrorCodes } from './error-codes.ts';
export type { CliErrorCode } from './error-codes.ts';
export type { ErrorValue } from './errors.schema.ts';

export type ErrorDetails = z.infer<typeof errorDetailsSchema>;

export type ErrorDefinition = z.infer<typeof errorDefinitionSchema>;

/** A locally raised error, whose code must be declared in `cliErrorCodes`. */
export type LocalErrorDefinition = Omit<ErrorDefinition, 'code'> & { code: CliErrorCode };

export class CliError extends Error {
  public readonly code: string;
  public readonly hint: string;
  public readonly details: ErrorDetails | undefined;
  public readonly exitCode: number;
  public readonly retryable: boolean;

  constructor(definition: LocalErrorDefinition);
  /**
   * Preserve a code that came from outside this CLI version, such as an API
   * response or another CLI's output, or re-wrap an existing `CliError` with
   * its already-checked code. Use only at those boundaries.
   */
  constructor(definition: ErrorDefinition, source: 'external');
  constructor(definition: ErrorDefinition) {
    super(definition.message);
    this.name = 'CliError';
    this.code = definition.code;
    this.hint = definition.hint;
    this.retryable = definition.retryable ?? false;
    this.details = definition.details;
    this.exitCode = definition.exitCode ?? 1;
  }
}

export const cliErrors = {
  invalidArguments: (message: string): CliError =>
    new CliError({
      code: 'INVALID_ARGUMENTS',
      message,
      hint: 'Run malm --help or the relevant command --help for valid usage.',
      exitCode: 2,
    }),
  credentialStoreUnavailable: (cause: string): CliError =>
    new CliError({
      code: 'CREDENTIAL_STORE_UNAVAILABLE',
      message: 'The secure credential store is unavailable',
      details: { cause },
      hint: 'Check access to the system credential store and try again. On a headless host with no keychain, skip login: set MALM_API_KEY to an organization API key (and MALM_API_ORIGIN to your server).',
    }),
  internal: (): CliError =>
    new CliError({
      code: 'INTERNAL_ERROR',
      message: 'The command could not be completed',
      hint: 'Retry the command. If it fails again, inspect the reported local diagnostics.',
    }),
  localJsonInvalid: (filename: string): CliError =>
    new CliError({
      code: 'LOCAL_FILE_INVALID',
      message: `Could not read valid JSON from ${filename}`,
      hint: 'Check that the file exists and contains valid JSON.',
      details: { filename },
    }),
  updateFailed: (stage: 'package_update' | 'updated_cli'): CliError =>
    new CliError({
      code: 'UPDATE_FAILED',
      message: 'The Malm CLI could not be updated',
      hint:
        stage === 'package_update'
          ? 'Check npm access and retry malm update.'
          : 'The package was updated. Run malm eval setup to repair the Skill installation.',
      details: { stage },
    }),
} as const;
