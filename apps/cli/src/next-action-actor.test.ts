import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommanderError } from 'commander';
import { commandInputError, createCli } from './cli.ts';
import { printError } from './presentation.ts';

vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    getPassword = () => Promise.resolve(null);
  },
}));

beforeEach(async () => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('MALM_API_KEY', undefined);
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  const home = await mkdtemp(join(tmpdir(), 'malm-actor-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('MALM_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs the CLI the way index.ts does and returns its JSON output. */
const malm = async (argv: string[]) => {
  const stdout: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  const program = createCli('/unused-package-root');
  await program.parseAsync(['--json', ...argv], { from: 'user' }).catch((error: Error) => {
    printError(error instanceof CommanderError ? commandInputError(program, error) : error, 'json');
  });
  process.exitCode = undefined;
  const output: unknown = JSON.parse(stdout.join(''));
  return output;
};

test('every next_action says whether the agent or the user acts', async () => {
  expect(await malm(['whoami'])).toMatchObject({
    error: {
      details: {
        next_action: {
          argv: ['malm', '--api-origin', 'https://api.malmhq.com', '--profile', 'default', 'login'],
          cwd: process.cwd(),
          actor: 'user',
        },
      },
    },
  });
  expect(await malm(['whoami', '--unknown'])).toMatchObject({
    error: {
      details: {
        next_action: {
          argv: ['malm', 'whoami', '--help'],
          cwd: process.cwd(),
          actor: 'agent',
        },
      },
    },
  });
});
