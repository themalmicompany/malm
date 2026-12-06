import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { harborPython } from '../check-readiness.ts';
import { evaluationRuntimeFile } from '../../runtime-file.ts';

/** OS ownership ends when the parent dies; callers retain their own recovery metadata. */
export const lockFile = async (path: string, signal?: AbortSignal) => {
  signal?.throwIfAborted();
  const child = spawn(
    harborPython(),
    [evaluationRuntimeFile('execution/admission/file-lock.py'), path],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const abort = () => {
    child.kill('SIGTERM');
  };
  signal?.addEventListener('abort', abort, { once: true });
  const lines = createInterface({ input: child.stdout });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => {
        reject(new Error('The file lock could not start.'));
      });
      child.once('close', () => {
        reject(new Error('File ownership was interrupted.'));
      });
      lines.once('line', (line) => {
        if (line === 'locked') {
          resolve();
        } else {
          reject(new Error('Invalid file-lock acknowledgement.'));
        }
      });
    });
    signal?.throwIfAborted();
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  } finally {
    lines.close();
    signal?.removeEventListener('abort', abort);
  }
  let released = false;
  return async () => {
    if (released) {
      return;
    }
    released = true;
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      await once(child, 'close');
    }
  };
};
