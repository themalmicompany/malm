import type { runProcess } from './process.ts';
import { serverError } from './failures.ts';

type Run = typeof runProcess;

const terminalStatuses = ['completed', 'failed', 'cancelled'];

/**
 * List the executions that are not finished, one `<evaluation> <execution>` pair each.
 * An interrupted first install never ran the migrations, so it has none.
 */
export const listActiveExecutions = async (run: Run, kubectl: string[]): Promise<string[]> => {
  const result = await run([
    ...kubectl,
    'exec',
    'deploy/malm-postgresql',
    '--',
    'sh',
    '-c',
    `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F ' ' -v ON_ERROR_STOP=1 -c "SELECT evaluation_id, id FROM malm.executions WHERE status NOT IN (${terminalStatuses.map((status) => `'${status}'`).join(',')}) ORDER BY created_at"`,
  ]);
  if (result.code !== 0 && /relation "malm\.executions" does not exist/u.test(result.stderr)) {
    return [];
  }
  if (result.code !== 0) {
    throw serverError(
      'ACTIVE_EXECUTIONS_QUERY_FAILED',
      'The local server could not list its running executions, so nothing was changed.',
      'Check that the cluster is running, then run the same command again.',
    );
  }
  return result.stdout.split('\n').filter((line) => line.trim() !== '');
};
