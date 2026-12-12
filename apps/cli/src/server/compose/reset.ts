import type { z } from 'zod';
import { runProcess } from '../process.ts';
import type { runProcess as runProcessType } from '../process.ts';
import { confirmReset } from '../reset-confirm.ts';
import { serverResetOptionsSchema } from '../server.schema.ts';
import { readServerState, withServerMutationLock } from '../state.ts';
import { removeLocalServer } from './down.ts';
import type { ComposeUpResult } from './up.ts';
import { composeUp } from './up.ts';

type ResetDependencies = {
  stdinIsTty?: boolean;
  confirm?: () => Promise<boolean>;
  run?: typeof runProcessType;
  packageRoot?: string;
  cwd?: string;
  progress?: (message: string) => void;
  log?: (message: string) => void;
};

/** Only the seams the caller set, so `exactOptionalPropertyTypes` keeps its default per field. */
const upDependencies = (dependencies: ResetDependencies) => {
  const { run, packageRoot, cwd, progress, log } = dependencies;
  return {
    ...(run === undefined ? {} : { run }),
    ...(packageRoot === undefined ? {} : { packageRoot }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(progress === undefined ? {} : { progress }),
    ...(log === undefined ? {} : { log }),
  };
};

const confirmSeams = (dependencies: ResetDependencies) => {
  const { confirm, stdinIsTty } = dependencies;
  return {
    ...(confirm === undefined ? {} : { confirm }),
    ...(stdinIsTty === undefined ? {} : { stdinIsTty }),
  };
};

/**
 * `malm server reset`: remove the local server with its data and credentials,
 * then install it again through the same path `up` uses. The confirmation comes
 * before anything is deleted.
 */
export const composeReset = async (
  raw: z.input<typeof serverResetOptionsSchema>,
  dependencies: ResetDependencies = {},
): Promise<ComposeUpResult> =>
  withServerMutationLock(async () => {
    const options = serverResetOptionsSchema.parse(raw);
    await confirmReset(confirmSeams(dependencies), options.yes);
    const port = (await readServerState())?.port;
    await removeLocalServer({}, dependencies.run ?? runProcess);
    return composeUp(
      {
        ...(options.source === undefined ? {} : { source: options.source }),
        // The server comes back on the port it published, so an eval's recorded origin still works.
        ...(port === undefined ? {} : { port, portExplicit: true }),
      },
      upDependencies(dependencies),
    );
  });
