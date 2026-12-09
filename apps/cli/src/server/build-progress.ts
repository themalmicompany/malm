const heartbeatMilliseconds = 60_000;

export const elapsed = (milliseconds: number): string => {
  const seconds = Math.floor(milliseconds / 1000);
  return seconds < 60
    ? `${String(seconds)}s`
    : `${String(Math.floor(seconds / 60))}m${String(seconds % 60).padStart(2, '0')}s`;
};

/** The image builds `server up` runs, one line when each starts and ends. */
export type BuildSteps = <T>(label: string, images: number, build: () => Promise<T>) => Promise<T>;

/**
 * Count the images up front, then report each build step and a heartbeat every
 * minute while one runs. A step may cover several images when one script builds them.
 */
export const trackBuild = (total: number, log: (message: string) => void): BuildSteps => {
  log(
    `First build compiles ${String(total)} images from source; this can take 15–25 minutes. Later runs reuse the cache.`,
  );
  let done = 0;
  return async (label, images, build) => {
    const position =
      images === 1
        ? `image ${String(done + 1)}/${String(total)}`
        : `images ${String(done + 1)}-${String(done + images)}/${String(total)}`;
    const started = Date.now();
    log(`Build: ${position} ${label}…`);
    const timer = setInterval(() => {
      log(`…still building ${label} (${elapsed(Date.now() - started)})`);
    }, heartbeatMilliseconds);
    try {
      const result = await build();
      done += images;
      log(`Build: ${position} ${label}… done in ${elapsed(Date.now() - started)}`);
      return result;
    } finally {
      clearInterval(timer);
    }
  };
};
