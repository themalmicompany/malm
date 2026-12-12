import type { controllerExecutionActionSchema } from '@malm/eval-contracts';
import { errorCode, exitCode } from '@malm/os-compat';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import {
  ControllerOperationError,
  controlStrippedText,
  reportControllerError,
} from '../diagnostics.ts';

/**
 * The only refusals whose message is written for the user. Every other failure
 * keeps its cause in the private diagnostic and shows a generic reason.
 */
export const userRefusals: Record<string, string> = {
  PREPARATION_SANDBOX_PROVIDER_UNAVAILABLE:
    'Keep the organization on the kubernetes sandbox, then run eval setup again; provider image builds are not available yet.',
  PREPARATION_INTERFACE_UNSUPPORTED:
    'Switch the eval to a CLI interface (published package or uploaded Linux executable), a stdio MCP server from a published package, a plugin from an npm package, or a remote HTTP MCP server, then run eval setup again.',
  PREPARATION_LOCAL_SOURCE_INVALID:
    'Point source.path at a single raw Linux executable (ELF) for the eval platform, then run eval setup again.',
  PREPARATION_DOWNLOAD_FAILED:
    'Use a public HTTPS release URL for the executable, then run eval setup again.',
  PREPARATION_DOWNLOAD_CHECKSUM_MISMATCH:
    'Verify the release URL and the publisher checksum, then run eval setup again.',
  PREPARATION_DOWNLOAD_INVALID:
    'Point source.url at a single Linux executable for the eval platform, then run eval setup again.',
  PREPARATION_LOCAL_SOURCE_TOO_LARGE:
    'Supply a smaller Linux executable, or raise disk_mib if the message names the disk budget, then run eval setup again.',
  PREPARATION_OUT_OF_MEMORY:
    'Run eval setup again; if it repeats, ask the Malm operator to raise the preparation memory.',
  PREPARATION_DISK_EXHAUSTED:
    'Run eval setup again; if it repeats, ask the Malm operator to raise the preparation disk.',
  PREPARATION_BUILDER_LOST:
    'Run eval setup again, with fewer evals preparing in parallel if several were running.',
  PREPARATION_TRANSFER_TIMEOUT:
    'Run eval setup again; if it repeats, ask the Malm operator about the transfer limit.',
  PREPARATION_TRANSFER_FAILED:
    'Run eval setup again; if it repeats, ask the server operator to read the controller diagnostics for this execution.',
};

/** One failure line is enough to name the cause; the archive or transcript is never retained. */
const preparationCauseBytes = 2048;

/**
 * One bounded, control-free account of a failure chain: every named cause with
 * its own exit or errno code and the nearest exit status. A subprocess's stderr
 * is already inside its own message, so it is never emitted a second time.
 */
const preparationFailure = (error: unknown) => {
  const parts: string[] = [];
  let exit: number | undefined;
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth++) {
    exit ??= exitCode(current);
    const code = exitCode(current) ?? errorCode(current);
    const label = code === undefined ? current.name : `${current.name}[${String(code)}]`;
    const message = controlStrippedText(current.message);
    if (message) {
      parts.push(`${label}: ${message}`.slice(0, preparationCauseBytes));
    }
    current = current.cause;
  }
  return { cause: parts.join(' <- '), exit };
};

export type PreparationFailure = {
  code: string;
  reason: string;
  exitCode?: number | null | undefined;
  stderr?: string | undefined;
  error?: unknown;
};

/** The recorded exit, else the error chain's own, and the chain's stripped cause. */
const failureCause = (failure: PreparationFailure) => {
  const detail = failure.error ? preparationFailure(failure.error) : undefined;
  return { exitCodeValue: failure.exitCode ?? detail?.exit, cause: detail?.cause ?? '' };
};

/**
 * Every terminal preparation failure leaves one correlated private diagnostic:
 * its stable code, the action's ids, and the cause (exit status, bounded stderr
 * tail and the underlying error chain). The stderr never reaches the controller
 * log, and control characters are stripped before it reaches the receipt.
 */
export const reportPreparationFailure = async (
  config: ExecutionControllerConfig,
  scope: z.infer<typeof controllerExecutionActionSchema>['scope'],
  failure: PreparationFailure,
) => {
  const { exitCodeValue, cause } = failureCause(failure);
  const stderr = failure.stderr?.trim()
    ? controlStrippedText(failure.stderr).slice(-preparationCauseBytes)
    : undefined;
  const text = controlStrippedText(
    [
      failure.reason,
      exitCodeValue !== undefined ? `exit=${String(exitCodeValue)}` : undefined,
      stderr ? `stderr=${stderr}` : undefined,
      cause ? `cause=${cause}` : undefined,
    ]
      .filter((part): part is string => Boolean(part))
      .join('; '),
  ).slice(0, 4096);
  // The message already carries the stripped chain; the raw error stays out of
  // the receipt because its own message can embed unstripped tool output.
  await reportControllerError(
    config,
    new ControllerOperationError(failure.code, text),
    scope,
    'controller_preparation_failed',
  );
};
