import { confirm } from '@clack/prompts';
import { serverError } from './failures.ts';

/** The prompt names everything the reset destroys, not just "the data". */
export const resetConfirmationMessage =
  'Reset deletes the local database (accounts, organizations, evaluations), object storage, controller state and generated credentials, then reinstalls. Continue?';

/** Ask once, unless `--yes` or the caller cannot answer a prompt. */
export const confirmReset = async (
  dependencies: { confirm?: () => Promise<boolean>; stdinIsTty?: boolean },
  yes: boolean,
): Promise<boolean> => {
  if (yes) {
    return true;
  }
  const interactive = dependencies.stdinIsTty ?? process.stdin.isTTY;
  if (!interactive) {
    throw serverError(
      'RESET_CONFIRMATION_REQUIRED',
      'Resetting the local Malm server deletes its data and needs confirmation.',
      'Run malm server reset --yes in a non-interactive context.',
    );
  }
  const approved = await (
    dependencies.confirm ??
    (async () => (await confirm({ message: resetConfirmationMessage })) === true)
  )();
  if (!approved) {
    throw serverError(
      'RESET_CANCELLED',
      'Reset was cancelled; the local server was left untouched.',
      'Run malm server reset again and confirm, or pass --yes.',
    );
  }
  return true;
};
