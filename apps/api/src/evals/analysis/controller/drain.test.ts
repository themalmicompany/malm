import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  ControllerAnalysisDrainError,
  controllerAnalysisDrainMilliseconds,
  drainControllerAnalysis,
} from './drain.ts';

describe('analysis drain signal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('keeps the analysis live until the full window after a controller shutdown', () => {
    vi.useFakeTimers();
    const shutdown = new AbortController();
    const drain = drainControllerAnalysis(shutdown.signal);
    shutdown.abort();
    vi.advanceTimersByTime(controllerAnalysisDrainMilliseconds - 1);
    expect(drain.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(drain.signal.aborted).toBe(true);
    expect(drain.signal.reason).toBeInstanceOf(ControllerAnalysisDrainError);
    expect(() => {
      drain.signal.throwIfAborted();
    }).toThrow(ControllerAnalysisDrainError);
    drain.dispose();
  });

  test('starts the window when the controller already shut down', () => {
    vi.useFakeTimers();
    const shutdown = new AbortController();
    shutdown.abort();
    const drain = drainControllerAnalysis(shutdown.signal, 1000);
    expect(drain.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(drain.signal.reason).toBeInstanceOf(ControllerAnalysisDrainError);
    drain.dispose();
  });

  test('dispose cancels the deadline', () => {
    vi.useFakeTimers();
    const shutdown = new AbortController();
    const drain = drainControllerAnalysis(shutdown.signal, 1000);
    shutdown.abort();
    drain.dispose();
    vi.advanceTimersByTime(5000);
    expect(drain.signal.aborted).toBe(false);
  });
});
