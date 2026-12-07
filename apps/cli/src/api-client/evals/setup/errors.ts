import { CliError } from '../../../errors.ts';
import { ApiHttpError, unsupportedCliVersion } from '../../client.ts';
import { shellArgument } from '../../../presentation.ts';

/**
 * The cloud revision or stored definition no longer agrees with the local
 * receipt or lock entry. `firstCreate: true` marks a first create, where no
 * lock entry exists yet and only the evaluation selected with `--evaluation`
 * is wrong. `evaluationDeleted: true` marks a lock entry whose evaluation the
 * server no longer returns. `nextArgv` overrides the read-first recovery with
 * the caller's account-scoped command.
 */
export const setupConflict = (
  message: string,
  recovery: {
    evaluationId?: string;
    firstCreate?: boolean;
    evaluationDeleted?: boolean;
    nextArgv?: string[];
  } = {},
) => {
  // A revision conflict means someone else changed the cloud definition. The
  // next action must read it before the lock entry goes away, or a retry of the
  // same command loops on the same conflict.
  const readArgv =
    !recovery.firstCreate && !recovery.evaluationDeleted && recovery.evaluationId
      ? ['malm', 'eval', 'show', '--evaluation', recovery.evaluationId]
      : null;
  const nextArgv = recovery.nextArgv ?? readArgv;
  return new CliError({
    code: 'SETUP_CONFLICT',
    message,
    hint: recovery.firstCreate
      ? 'Repeat setup with the evaluation that matches this configuration.'
      : recovery.evaluationDeleted
        ? 'Remove the .malm/eval.lock.json entry for this configuration, then run malm eval setup without --evaluation to create a new evaluation.'
        : `Read the newer cloud definition with malm eval show --evaluation ${recovery.evaluationId ?? '<id>'} before removing the .malm/eval.lock.json entry, then run malm eval setup --evaluation ${recovery.evaluationId ?? '<id>'} to update the existing evaluation.`,
    ...(nextArgv ? { details: { next_action: { argv: nextArgv, cwd: process.cwd() } } } : {}),
  });
};

export const setupFailure = (
  error: unknown,
  context: {
    stage: string;
    config: string;
    pending?: string;
    argv: string[];
    input?: string;
    index?: number;
  },
) => {
  if (unsupportedCliVersion(error)) {
    return error;
  }
  const api = error instanceof ApiHttpError;
  const rejected = api && error.status >= 400 && error.status < 500 && error.status !== 408;
  const cause = error instanceof CliError ? error : null;
  const conflict = cause?.code === 'SETUP_CONFLICT' ? cause : null;
  // A held guard is a local prerequisite: resuming before it clears repeats the
  // same error, so its "delete the guard" hint must reach the user unchanged.
  const locked = cause?.code === 'SETUP_LOCKED' ? cause : null;
  const next = context.pending ? [...context.argv, '--resume'] : context.argv;
  const pendingHint = `Resume the original setup: ${next.map(shellArgument).join(' ')}. If creation lost its response, locate the existing definition with malm eval list and add --evaluation <id>.`;
  // Resuming a retained receipt repeats the same conflict; a conflict must also
  // name the receipt so the user can clear it before the conflict-free retry.
  const conflictHint =
    conflict && context.pending
      ? `Delete the retained setup receipt at ${context.pending} before repeating setup.`
      : null;
  // A resume that cannot match the receipt repeats SETUP_SCOPE_INVALID; the way
  // out is deleting the local receipt, which discards the unfinished request.
  const mismatched =
    cause?.code === 'SETUP_SCOPE_INVALID' && context.pending !== undefined
      ? { hint: cause.hint, receipt: context.pending }
      : null;
  const hint = mismatched
    ? `${mismatched.hint}. To discard the unfinished request instead, delete the retained setup receipt at ${mismatched.receipt}, then repeat setup without --resume. If creation lost its response, locate the existing definition with malm eval list and add --evaluation <id>.`
    : conflict
      ? conflictHint
        ? `${conflict.hint} ${conflictHint}`
        : conflict.hint
      : locked
        ? locked.hint
        : context.pending
          ? pendingHint
          : (cause?.hint ?? 'Correct the local prerequisite or account access, then repeat setup.');
  const definition = {
    message: cause?.message ?? 'Setup did not finish; the cause is not yet known.',
    hint,
    retryable: cause?.retryable ?? false,
    details: {
      ...cause?.details,
      stage: context.stage,
      config_path: context.config,
      ...(context.input === undefined
        ? {}
        : { input_path: context.input, input_index: context.index ?? null }),
      outcome: rejected ? 'rejected' : context.pending ? 'uncertain' : 'not_submitted',
      ...(context.pending ? { receipt_path: context.pending } : {}),
      next_action:
        context.stage === 'authenticate' && cause?.details?.['next_action']
          ? cause.details['next_action']
          : (conflict?.details?.['next_action'] ?? {
              argv: conflict || mismatched ? context.argv : next,
              cwd: process.cwd(),
            }),
      ...(api ? { cause_code: error.code, status: error.status } : {}),
    },
  };
  if (cause && !api) {
    return new CliError({ ...definition, code: cause.code }, 'external');
  }
  return new CliError({
    ...definition,
    code: rejected ? 'SETUP_REJECTED' : 'SETUP_INCOMPLETE',
  });
};
