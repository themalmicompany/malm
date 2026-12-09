import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { chmod, mkdir, open } from 'node:fs/promises';
import { CliError } from '../errors.ts';
import { writeFileAtomic } from '../files.ts';
import { claudePlanConfigDir, claudePlanContainerTokenPath } from './connection.ts';
import {
  claudeOauthTokenPattern,
  claudePlanContainerTokenResultSchema,
} from './claude-plan.schema.ts';

const tokenInvalid = () =>
  new CliError({
    code: 'AI_PROVIDER_TOKEN_INVALID',
    message: 'The pasted Claude setup token is not valid.',
    hint: 'Run claude setup-token again and paste the value it prints; it starts with sk-ant-oat.',
  });

const cancelled = () =>
  new CliError({
    code: 'AI_PROVIDER_CANCELLED',
    message: 'No Claude setup token was entered, so nothing was changed.',
    hint: 'Run malm ai-providers add claude-plan again and paste the token from claude setup-token.',
  });

const writeFailed = () =>
  new CliError({
    code: 'AI_PROVIDER_TOKEN_WRITE_FAILED',
    message: 'The Claude setup token could not be saved to the profile directory.',
    hint: 'Check that your MALM_HOME directory is writable by your user, then retry malm ai-providers add claude-plan.',
  });

const tokenMissing = () =>
  new CliError({
    code: 'AI_PROVIDER_TOKEN_MISSING',
    message: 'No Claude plan token is saved on this machine.',
    hint: 'Run malm ai-providers add claude-plan, then retry.',
  });

/** The stdin surface the token reader needs. */
type ContainerTokenStream = NodeJS.ReadableStream & {
  setRawMode?: (mode: boolean) => void;
};

/** Bracketed paste wraps a paste in these markers; neither belongs in the token. */
const bracketedPasteMarkers = ['\u001b[200~', '\u001b[201~'];

/** Read a pasted token without echoing it; only the hidden TTY path needs raw mode. */
const readHidden = (stream: ContainerTokenStream): Promise<string> =>
  new Promise((resolve, reject) => {
    let value = '';
    // A paste marker can arrive split across chunks; hold a trailing prefix.
    let heldMarker = '';
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('error', onError);
      stream.setRawMode?.(false);
      stream.pause();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const takeText = (chunk: Buffer | string) => {
      let text = heldMarker + chunk.toString();
      heldMarker = '';
      for (let length = Math.min(6, text.length); length > 0; length -= 1) {
        const suffix = text.slice(-length);
        if (
          bracketedPasteMarkers.some((marker) => marker !== suffix && marker.startsWith(suffix))
        ) {
          heldMarker = suffix;
          text = text.slice(0, -length);
          break;
        }
      }
      for (const marker of bracketedPasteMarkers) {
        text = text.replaceAll(marker, '');
      }
      return text;
    };
    // True when the character ends the read.
    const ends = (character: string) => {
      if (character === '\u0003' || (character === '\u0004' && value === '')) {
        cleanup();
        reject(cancelled());
        return true;
      }
      if (character === '\r' || character === '\n' || character === '\u0004') {
        cleanup();
        resolve(value);
        return true;
      }
      return false;
    };
    const edit = (character: string) => {
      if (character === '\u007f' || character === '\b') {
        value = value.slice(0, -1);
        return;
      }
      // A stray escape or other control character is not part of a token.
      if (character === '\u001b' || character < ' ') {
        return;
      }
      value += character;
    };
    const onData = (chunk: Buffer | string) => {
      for (const character of takeText(chunk)) {
        if (ends(character)) {
          return;
        }
        edit(character);
      }
    };
    stream.on('data', onData);
    stream.once('error', onError);
    stream.setRawMode?.(true);
    stream.resume();
  });

/** Read a pasted Claude setup token from a TTY without echoing it. */
export const readClaudeContainerToken = readHidden;

const checkTokenFile = (info: Stats, path: string) => {
  if (!info.isFile() || info.size === 0) {
    throw tokenMissing();
  }
  if (info.size > 4096) {
    throw tokenInvalid();
  }
  if (
    process.platform !== 'win32' &&
    (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600)
  ) {
    throw new CliError({
      code: 'AI_PROVIDER_TOKEN_PERMISSIONS',
      message: 'The saved Claude plan token is not owned by this user with mode 0600.',
      hint: `Run chmod 600 ${path}, then retry.`,
    });
  }
};

/** Read the saved setup token for a local server Secret, never logging it. */
export const readClaudeContainerTokenForRun = async (profile: string): Promise<string> => {
  const path = claudePlanContainerTokenPath(profile);
  const handle = await open(
    path,
    process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => {
    throw tokenMissing();
  });
  try {
    checkTokenFile(await handle.stat(), path);
    const token = (await handle.readFile('utf8')).trim();
    if (!claudeOauthTokenPattern.test(token)) {
      throw tokenInvalid();
    }
    return token;
  } finally {
    await handle.close();
  }
};

/** Write the profile's setup token atomically with owner-only permissions. */
export const saveClaudeContainerToken = async (profile: string, raw: string) => {
  const token = raw.trim();
  if (!claudeOauthTokenPattern.test(token)) {
    throw tokenInvalid();
  }
  const directory = claudePlanConfigDir(profile);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  } catch {
    throw writeFailed();
  }
  const target = claudePlanContainerTokenPath(profile);
  try {
    await writeFileAtomic(target, token);
  } catch {
    throw writeFailed();
  }
  return claudePlanContainerTokenResultSchema.parse({
    profile,
    state: 'container_token_saved',
  });
};
