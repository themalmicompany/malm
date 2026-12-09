import { afterEach, describe, expect, test, vi } from 'vitest';

const clack = vi.hoisted(() => {
  const events: string[] = [];
  return {
    events,
    spinner: () => ({
      start: (text: string) => events.push(`start ${text}`),
      message: (text: string) => events.push(`message ${text}`),
      clear: () => events.push('clear'),
      error: (text: string) => events.push(`error ${text}`),
    }),
    log: {
      message: (text: string, options: { symbol: string }) =>
        events.push(`done ${options.symbol} ${text}`),
      info: (text: string) => events.push(`info ${text}`),
    },
  };
});
vi.mock('@clack/prompts', () => ({ spinner: clack.spinner, log: clack.log }));

const { phaseLines, phaseReporter } = await import('./phase-progress.ts');

const clock =
  (...times: number[]) =>
  () =>
    times.shift() ?? 0;

afterEach(() => {
  clack.events.length = 0;
  vi.restoreAllMocks();
});

describe('phase reporter', () => {
  test('--json and non-terminal runs print one plain stderr line per phase and no step text', () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const reporter = phaseReporter('json');
    reporter.progress('preflight');
    reporter.step('Pull: malm-controller… (0/3 images)');
    reporter.log('AppArmor is unavailable.');
    reporter.progress('build');
    reporter.finish();
    expect(lines).toStrictEqual([
      `${phaseLines.preflight}\n`,
      'AppArmor is unavailable.\n',
      `${phaseLines.build}\n`,
    ]);
    expect(clack.events).toStrictEqual([]);
  });

  test('a terminal run shows a spinner per phase that ends with its time', () => {
    const reporter = phaseReporter('human', clock(0, 125_000, 125_000, 130_000));
    reporter.progress('build');
    reporter.step('Pull: malm-compute… (1/3 images, 940 MB done)');
    reporter.progress('cluster');
    reporter.finish();
    expect(clack.events).toStrictEqual([
      `start ${phaseLines.build}`,
      'message Pull: malm-compute… (1/3 images, 940 MB done)',
      'clear',
      expect.stringMatching(new RegExp(`^done .*✓.* ${phaseLines.build} \\(2m05s\\)$`, 'u')),
      `start ${phaseLines.cluster}`,
      'clear',
      expect.stringMatching(new RegExp(`^done .*✓.* ${phaseLines.cluster} \\(5s\\)$`, 'u')),
    ]);
  });

  test('a failed phase is marked and a durable line resumes the spinner', () => {
    const reporter = phaseReporter('human', clock(0, 3000));
    reporter.progress('install');
    reporter.log('A warning.');
    reporter.fail();
    expect(clack.events).toStrictEqual([
      `start ${phaseLines.install}`,
      'clear',
      'info A warning.',
      `start ${phaseLines.install}`,
      'clear',
      expect.stringMatching(new RegExp(`^done .*✗.* ${phaseLines.install} \\(3s\\) failed$`, 'u')),
    ]);
  });
});
