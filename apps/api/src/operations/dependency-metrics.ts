/** Scrapes must answer promptly even when the database does not. */
export const dependencyCheckTimeoutMs = 2000;

const postgresUp = '# TYPE malm_postgres_up gauge\nmalm_postgres_up 1\n';
const postgresDown = '# TYPE malm_postgres_up gauge\nmalm_postgres_up 0\n';

/** Report whether the probe answers before the deadline; the probe reads no tenant data. */
export const postgresUpMetric = async (
  probe: () => Promise<unknown>,
  timeoutMs = dependencyCheckTimeoutMs,
) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      probe(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('PostgreSQL check timed out.'));
        }, timeoutMs);
      }),
    ]);
    return postgresUp;
  } catch {
    return postgresDown;
  } finally {
    clearTimeout(timer);
  }
};
