import { log, spinner } from '@clack/prompts';
import { styleText } from 'node:util';
import type { OutputMode } from '../presentation.ts';
import { elapsed } from './build-progress.ts';
import type { ServerPhase } from './lifecycle.ts';

export const phaseLines: Record<ServerPhase, string> = {
  preflight: 'Preflight: Docker, ports and local state',
  build: 'Images: build or pull the local images',
  cluster: 'Cluster: prepare the runtime',
  import: 'Import: load the API image',
  install: 'Install: Malm chart',
  admin: 'Admin: first built-in admin',
  profile: 'Profile: save the local profile',
};

type Running = { line: string; text: string; started: number; spinner: ReturnType<typeof spinner> };

/**
 * One reporter per command run. On a terminal each phase is a spinner that ends as
 * `✓ <phase> (<time>)` and `step` replaces its text. In --json and non-terminal runs
 * (`mode` is json whenever stdout or stdin is not a terminal) every phase is one plain
 * stderr line, `step` prints nothing and `log` prints a plain line.
 */
export const phaseReporter = (mode: OutputMode, now: () => number = Date.now) => {
  const output = process.stderr;
  let running: Running | undefined;
  const end = (symbol: string, suffix = ''): void => {
    if (running) {
      running.spinner.clear();
      log.message(`${running.line} (${elapsed(now() - running.started)})${suffix}`, {
        symbol,
        output,
      });
      running = undefined;
    }
  };
  return {
    progress: (phase: ServerPhase): void => {
      const line = phaseLines[phase];
      if (mode === 'json') {
        output.write(`${line}\n`);
        return;
      }
      end(styleText('green', '✓'));
      const live = spinner({ output });
      live.start(line);
      running = { line, text: line, started: now(), spinner: live };
    },
    step: (text: string): void => {
      if (running) {
        running.text = text;
        running.spinner.message(text);
      }
    },
    log: (message: string): void => {
      if (mode === 'json' || !running) {
        output.write(`${message}\n`);
        return;
      }
      // A durable line cannot share the spinner's row: print it, then resume the spinner.
      running.spinner.clear();
      log.info(message, { output });
      running.spinner.start(running.text);
    },
    finish: (): void => {
      end(styleText('green', '✓'));
    },
    fail: (): void => {
      end(styleText('red', '✗'), ' failed');
    },
  };
};
