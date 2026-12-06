import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';

/** Stream potentially large compiler output to disk, not an in-memory error message. */
export const runLocalBuildCommand = async (command: string, args: string[], logPath: string) => {
  const log = await open(logPath, 'a', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', log.fd, log.fd] });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `Candidate preparation failed (exit ${String(code)}). Read ${logPath} for the package, compiler or installation error. Correct the source/version, build instructions or missing dependency and rerun setup. No new candidate was saved.`,
            ),
          );
        }
      });
    });
  } finally {
    await log.close();
  }
};
