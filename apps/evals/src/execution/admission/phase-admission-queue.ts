import type { WaitingPhase } from './phase-admission-queue.schema.ts';

/** In-process task/review capacity for one execution; the API owns durable job dispatch. */
export class PhaseAdmissionQueue {
  private active = 0;
  private waiting: WaitingPhase[] = [];
  private failure: Error | undefined;

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('The phase concurrency must be a positive integer.');
    }
  }

  acquire(signal?: AbortSignal): Promise<() => Promise<void>> {
    signal?.throwIfAborted();
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    return new Promise((resolve, reject) => {
      const item: WaitingPhase = {
        resolve,
        reject,
        detach: () => signal?.removeEventListener('abort', abort),
      };
      const abort = () => {
        this.cancel(item, new Error('Phase admission was cancelled.'));
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.push(item);
      if (signal?.aborted) {
        abort();
      }
      this.dispatch();
    });
  }

  /** Stop new admissions; callers still terminate and clean up active work. */
  stop(error: Error) {
    this.failure ??= error;
    for (const item of [...this.waiting]) {
      this.cancel(item, this.failure);
    }
  }

  private cancel(item: WaitingPhase, error: Error) {
    item.detach();
    this.waiting = this.waiting.filter((entry) => entry !== item);
    item.reject(error);
  }

  private dispatch() {
    if (this.failure) {
      return;
    }
    while (this.active < this.limit) {
      const item = this.waiting.shift();
      if (!item) {
        return;
      }
      item.detach();
      this.active++;
      let released = false;
      item.resolve(() => {
        if (!released) {
          released = true;
          this.active--;
          this.dispatch();
        }
        return Promise.resolve();
      });
    }
  }
}
