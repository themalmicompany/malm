import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export const isWindows = process.platform === 'win32';

/** Run npm through Node on Windows, without interpreting arguments in cmd.exe. */
export const npmCommand = (args: string[]): [string, string[]] => {
  if (!isWindows) {
    return ['npm', args];
  }
  const shim = execFileSync('where.exe', ['npm.cmd'], { encoding: 'utf8' })
    .trim()
    .split(/\r?\n/u)[0];
  if (!shim) {
    throw new Error('npm.cmd was not found on PATH');
  }
  const require = createRequire(join(dirname(shim), 'package.json'));
  const cli = join(dirname(require.resolve('npm/package.json')), 'bin', 'npm-cli.js');
  return [process.execPath, [cli, ...args]];
};

export { errorCode, exitCode } from './errors.ts';
