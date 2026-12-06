import type { PreparedEvalCandidate } from '@malm/eval-contracts';

import { executePreparationDocker as execute } from '../docker/runner.ts';

/** An explicit offline probe catches wrappers whose executable or runtime is missing. */
export const checkCliReadiness = async (
  candidate: PreparedEvalCandidate,
  args: string[],
): Promise<void> => {
  if (candidate.kind !== 'cli') {
    throw new Error('CLI readiness requires a prepared CLI candidate.');
  }
  try {
    for (const shellMode of ['-c', '-lc']) {
      await execute([
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        'malm',
        '--workdir',
        candidate.runtime.working_directory,
        '--entrypoint',
        'sh',
        candidate.runtime.image_id,
        shellMode,
        'exec "$@"',
        'readiness',
        candidate.command,
        ...args,
      ]);
    }
  } catch (error) {
    const diagnostic =
      error instanceof Error ? error.message.slice(-4000) : 'No diagnostic was returned.';
    throw new Error(
      `CLI readiness failed for ${candidate.command} with arguments ${JSON.stringify(args)}. The candidate is not ready for evaluation. ` +
        'Check that installation scripts completed and the executable and runtime libraries work as user malm. ' +
        'The configured readiness command must work without credentials or network access. Correct the installation or interface.readiness_args, then repeat setup. ' +
        `Diagnostic: ${diagnostic}`,
      { cause: error },
    );
  }
};
