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

const stderrIsTty = (value: boolean) => {
  Object.defineProperty(process.stderr, 'isTTY', { value, configurable: true });
};

afterEach(() => {
  clack.events.length = 0;
  vi.restoreAllMocks();
  Object.defineProperty(process.stderr, 'isTTY', { value: undefined, configurable: true });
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

  test('a human run with stderr redirected prints plain lines, not spinner frames', () => {
    stderrIsTty(false);
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const reporter = phaseReporter('human');
    reporter.progress('build');
    reporter.finish();
    expect(lines).toStrictEqual([`${phaseLines.build}\n`]);
    expect(clack.events).toStrictEqual([]);
  });

  test('Ctrl-C stops the spinner and re-raises the signal so the process still exits', () => {
    stderrIsTty(true);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const removeAll = vi.spyOn(process, 'removeAllListeners');
    const reporter = phaseReporter('human');
    reporter.progress('build');
    process.emit('SIGINT');
    expect(clack.events).toStrictEqual([`start ${phaseLines.build}`, 'clear']);
    expect(removeAll).toHaveBeenCalledWith('SIGINT');
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  test('the Ctrl-C handler is removed when the phase ends', () => {
    stderrIsTty(true);
    const before = process.listenerCount('SIGINT');
    const reporter = phaseReporter('human');
    reporter.progress('build');
    reporter.finish();
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  test('a terminal run shows a spinner per phase that ends with its time', () => {
    stderrIsTty(true);
    const reporter = phaseReporter('human', clock(0, 125_000, 125_000, 130_000));
    reporter.progress('build');
    reporter.step('Pull: malm-compute… (1/3 images, 940 MB image size)');
    reporter.progress('cluster');
    reporter.finish();
    expect(clack.events).toStrictEqual([
      `start ${phaseLines.build}`,
      'message Pull: malm-compute… (1/3 images, 940 MB image size)',
      'clear',
      expect.stringMatching(new RegExp(`^done .*✓.* ${phaseLines.build} \\(2m05s\\)$`, 'u')),
      `start ${phaseLines.cluster}`,
      'clear',
      expect.stringMatching(new RegExp(`^done .*✓.* ${phaseLines.cluster} \\(5s\\)$`, 'u')),
    ]);
  });

  test('a failed phase is marked and a durable line resumes the spinner', () => {
    stderrIsTty(true);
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
