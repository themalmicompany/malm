/**
 * The controller service unit stops with `TimeoutStopSec=240`; give an already-running analysis
 * most of that window to finish and publish before its child is stopped. The remaining margin
 * covers the publish acknowledgement and release writes.
 */
export const controllerAnalysisDrainMilliseconds = 200_000;

/**
 * Abort reason for the controller's own shutdown deadline; a user cancellation never uses it.
 * It is an Error so `throwIfAborted` surfaces a real error instead of a bare string reason.
 */
export class ControllerAnalysisDrainError extends Error {
  readonly code = 'malm_controller_analysis_drain_expired';
  constructor() {
    super('Analysis drain deadline reached during controller shutdown.');
    this.name = 'ControllerAnalysisDrainError';
  }
}

/** The stop signal and cleanup for one claimed analysis during a controller shutdown. */
export type AnalysisDrain = {
  signal: AbortSignal;
  dispose: () => void;
};

/**
 * Return the stop signal for one claimed analysis. It stays live until `windowMilliseconds` after
 * the controller shuts down, then aborts; without shutdown it never aborts.
 */
export const drainControllerAnalysis = (
  shutdown: AbortSignal,
  windowMilliseconds = controllerAnalysisDrainMilliseconds,
): AnalysisDrain => {
  const deadline = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expire = () => {
    deadline.abort(new ControllerAnalysisDrainError());
  };
  const stop = () => {
    timer = setTimeout(expire, windowMilliseconds);
    timer.unref();
  };
  if (shutdown.aborted) {
    stop();
  } else {
    shutdown.addEventListener('abort', stop, { once: true });
  }
  return {
    signal: deadline.signal,
    dispose: () => {
      shutdown.removeEventListener('abort', stop);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
};
