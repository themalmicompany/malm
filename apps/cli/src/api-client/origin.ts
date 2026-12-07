import { CliError } from '../errors.ts';
import { readServerState } from '../server/state.ts';
import { apiOrigin } from './client.ts';

/** No origin was named and no local server is recorded: Malm never guesses a hosted API. */
export const originRequired = () =>
  new CliError({
    code: 'ORIGIN_REQUIRED',
    message: 'No API origin was chosen and no local server is recorded.',
    hint: 'Run malm server up to start a local server, or pass --api-origin (or set MALM_API_ORIGIN) to use another server.',
    exitCode: 2,
  });

export type OriginSelection = {
  apiOrigin?: string | undefined;
  allowLoopbackHttp: boolean;
};

/** The local server this machine recorded. An unreadable record is an error, never "none". */
const recordedLocalServer = async () => {
  try {
    return await readServerState();
  } catch (error) {
    if (error instanceof CliError && error.code === 'SERVER_STATE_INVALID') {
      // malm server down cannot remove an unreadable record, so the hint points at the file instead.
      throw new CliError(
        {
          code: error.code,
          message: error.message,
          hint: `${error.hint} Or pass --api-origin to use another server.`,
          details: error.details,
          exitCode: error.exitCode,
          retryable: error.retryable,
        },
        'external',
      );
    }
    throw error;
  }
};

/**
 * The origin the recorded local server published, whatever profile a command
 * selects. The record is the only source that implies loopback HTTP, because
 * `server up` publishes the API on 127.0.0.1.
 */
const localServerOrigin = async (): Promise<string | undefined> => {
  const state = await recordedLocalServer();
  if (state === undefined) {
    return undefined;
  }
  try {
    return apiOrigin(state.origin, true);
  } catch {
    return undefined;
  }
};

/** The same origin, but only once `up` finished; plan authentication needs a running server. */
export const readyLocalServerOrigin = async (): Promise<string | undefined> => {
  const state = await readableLocalServer();
  if (state?.status !== 'ready') {
    return undefined;
  }
  try {
    return apiOrigin(state.origin, true);
  } catch {
    return undefined;
  }
};

/**
 * True when the selected origin is the recorded local server. Plan credentials
 * and their Secrets only belong to that server.
 */
export const selectedLocalServer = async (selection: OriginSelection): Promise<boolean> => {
  const selected = await resolveApiOrigin(selection);
  return selected === (await readyLocalServerOrigin());
};

/**
 * The credential profile the local server keeps its sign-in in, when `origin` is
 * that server. A plain `malm login` and `--profile local` then share one entry.
 */
export const localServerProfile = async (origin: string): Promise<string | undefined> => {
  const state = await readableLocalServer();
  if (state === undefined) {
    return undefined;
  }
  try {
    return apiOrigin(state.origin, true) === origin ? state.profile : undefined;
  } catch {
    return undefined;
  }
};

/** For callers that already hold an explicit origin: a broken record just means no local match. */
const readableLocalServer = async () => {
  try {
    return await recordedLocalServer();
  } catch (error) {
    if (error instanceof CliError && error.code === 'SERVER_STATE_INVALID') {
      return undefined;
    }
    throw error;
  }
};

/**
 * The recorded local server's origin when Malm may use it without being told:
 * undefined with no record, an error when the record is not ready or unreadable.
 */
export const chosenLocalServerOrigin = async (): Promise<string | undefined> => {
  const state = await recordedLocalServer();
  if (state !== undefined && state.status !== 'ready') {
    throw new CliError({
      code: 'SERVER_NOT_READY',
      message: 'The local server record is not ready, so Malm did not choose a server.',
      hint: 'Run malm server up to finish starting it, malm server down to remove it, or pass --api-origin to use another server.',
    });
  }
  return localServerOrigin();
};

/**
 * The one place that chooses an API origin: `--api-origin`, then
 * `MALM_API_ORIGIN`, then the recorded local server; with none of them it fails.
 * `--profile` only names a saved credential; it never chooses a server.
 * `fromLocalRecord` is true when only the local server record chose the origin.
 * A record that is not ready is an error, never a reason to pick another server.
 */
export const resolveOriginSource = async (
  selection: OriginSelection,
): Promise<{ origin: string; fromLocalRecord: boolean }> => {
  const requested = selection.apiOrigin ?? process.env['MALM_API_ORIGIN'];
  if (requested !== undefined) {
    // Setting MALM_API_ORIGIN is an explicit choice, so it may name a literal loopback http origin.
    const fromEnvironment = selection.apiOrigin === undefined;
    return {
      origin: apiOrigin(requested, selection.allowLoopbackHttp || fromEnvironment),
      fromLocalRecord: false,
    };
  }
  const local = await chosenLocalServerOrigin();
  if (local !== undefined) {
    return { origin: local, fromLocalRecord: true };
  }
  throw originRequired();
};

export const resolveApiOrigin = async (selection: OriginSelection): Promise<string> =>
  (await resolveOriginSource(selection)).origin;
