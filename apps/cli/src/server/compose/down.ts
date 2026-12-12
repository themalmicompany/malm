import { removeServerApiKey } from '../api-key-file.ts';
import { redactToolOutput, serverError } from '../failures.ts';
import { removeK3dServer } from '../lifecycle/down.ts';
import { runProcess } from '../process.ts';
import type { runProcess as runProcessType } from '../process.ts';
import type { ComposeServerState } from '../server.schema.ts';
import {
  pathIsFile,
  readServerState,
  removeServerFiles,
  serverDirectory,
  withServerMutationLock,
} from '../state.ts';
import { composeArgv, composeDirectory, composeFile } from './project.ts';
import { composeProcess } from './services.ts';

type Run = typeof runProcessType;

/** What `malm server down` removed, whichever runtime recorded the server. */
export type ComposeDownResult = {
  runtime: 'compose';
  removed: boolean;
  directory: string;
  profile_removed: boolean;
  images?: { removed: number; bytes: number };
  warnings: string[];
};

export type K3dDownResult = Awaited<ReturnType<typeof removeK3dServer>> & { runtime: 'k3d' };

const imageReferences = (record: ComposeServerState | undefined): string[] =>
  record?.images === undefined
    ? []
    : [record.images.api, record.images.controller, record.images.compute];

/** Docker's byte size per reference, or an empty map when one of them is gone. */
const imageSizes = async (run: Run, references: string[]): Promise<Map<string, number>> => {
  const sizes = new Map<string, number>();
  for (const reference of references) {
    const inspected = await run(['docker', 'image', 'inspect', '--format', '{{.Size}}', reference]);
    const size = Number(inspected.stdout.trim());
    if (inspected.code === 0 && Number.isSafeInteger(size)) {
      sizes.set(reference, size);
    }
  }
  return sizes;
};

/**
 * Delete the Malm images this install pulled or built. Only what is gone counts
 * as freed; an image Docker still needs stays and is named in a warning.
 */
const removeImages = async (
  run: Run,
  record: ComposeServerState | undefined,
  warnings: string[],
): Promise<{ removed: number; bytes: number }> => {
  const references = imageReferences(record);
  const sizes = await imageSizes(run, references);
  let removed = 0;
  let bytes = 0;
  for (const reference of references) {
    const result = await run(['docker', 'image', 'rm', reference]);
    if (result.code === 0) {
      removed += 1;
      bytes += sizes.get(reference) ?? 0;
      continue;
    }
    const detail = redactToolOutput(result.stderr);
    warnings.push(
      `The image ${reference} stays${detail ? `: ${detail}` : ''}. Remove it with docker image rm once nothing uses it.`,
    );
  }
  return { removed, bytes };
};

const stopProject = async (run: Run, warnings: string[], recorded: boolean): Promise<boolean> => {
  if (!(await pathIsFile(composeFile()))) {
    // Without the project file Compose cannot be asked to stop anything, so say
    // that instead of reporting a server this command never reached.
    if (recorded) {
      warnings.push(
        `The compose file ${composeFile()} is gone, so Docker Compose could not be asked to stop the project. If its containers still run, remove them with docker compose --project-name malm-server down --volumes.`,
      );
    }
    return false;
  }
  const stopped = await composeProcess(
    run,
    await composeArgv('down', '--volumes', '--remove-orphans'),
  );
  if (stopped.code !== 0) {
    const stderr = redactToolOutput(stopped.stderr);
    throw serverError(
      'COMPOSE_DOWN_FAILED',
      'Docker Compose could not stop and remove the local server.',
      stderr
        ? 'Fix what Docker reported, then run malm server down again. The server is still running.'
        : 'Check that Docker is running, then run malm server down again.',
      stderr ? { stderr } : {},
    );
  }
  return true;
};

/** The controller's state can be root-owned when Docker runs natively; name it instead of failing. */
const removeServerFilesQuietly = async (warnings: string[]): Promise<void> => {
  try {
    await removeServerFiles();
  } catch (error) {
    const detail = error instanceof Error ? redactToolOutput(error.message) : '';
    warnings.push(
      `Some files under ${serverDirectory()} could not be deleted${detail ? `: ${detail}` : ''}. Remove them with sudo rm -rf ${serverDirectory()}.`,
    );
  }
};

/** Remove the Compose install and everything under the CLI's server directory. */
const removeComposeServer = async (
  options: { removeImages?: boolean },
  run: Run,
): Promise<ComposeDownResult> => {
  const state = await readServerState();
  const record = state?.runtime === 'compose' ? state : undefined;
  const warnings: string[] = [];
  const stopped = await stopProject(run, warnings, record !== undefined);
  // Only the Compose call stops a server; a record without a project file is a
  // failed install whose files still go.
  const removed = stopped;
  const profileRemoved = await removeServerApiKey();
  const images = options.removeImages ? await removeImages(run, record, warnings) : undefined;
  await removeServerFilesQuietly(warnings);
  return {
    runtime: 'compose',
    removed,
    directory: composeDirectory(),
    profile_removed: profileRemoved,
    warnings,
    ...(images === undefined ? {} : { images }),
  };
};

/**
 * Remove whichever local server this machine recorded: the Compose project this
 * version installs, or the Kubernetes install an older version left behind.
 * The caller holds the local server mutation lock, so `reset` can reuse it.
 */
export const removeLocalServer = async (
  options: { removeImages?: boolean },
  run: Run,
): Promise<ComposeDownResult | K3dDownResult> => {
  const record = await readServerState();
  if (record?.runtime === 'k3d') {
    return {
      runtime: 'k3d',
      ...(await removeK3dServer({ run, removeImages: options.removeImages === true })),
    };
  }
  return removeComposeServer(options, run);
};

export const serverDown = async (
  options: { removeImages?: boolean } = {},
  dependencies: { run?: Run } = {},
): Promise<ComposeDownResult | K3dDownResult> =>
  withServerMutationLock(() => removeLocalServer(options, dependencies.run ?? runProcess));
