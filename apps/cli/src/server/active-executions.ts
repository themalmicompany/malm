import { isDeepStrictEqual } from 'node:util';
import type { runProcess } from './process.ts';
import { serverError } from './failures.ts';
import type { ServerState } from './server.schema.ts';

type Run = typeof runProcess;
type ControllerImages = NonNullable<ServerState['controller_images']>;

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
      'The local server could not list its running executions, so the controller was not upgraded.',
      'Check that the cluster is running, then run malm server up again.',
    );
  }
  return result.stdout.split('\n').filter((line) => line.trim() !== '');
};

/**
 * Each execution stays pinned to the controller release that started it, and the
 * image keeps only its own release. A different controller or runtime therefore
 * strands every execution that is not finished, so refuse before anything changes.
 */
export const refuseActiveExecutionsOnReleaseChange = async (
  run: Run,
  {
    kubectl,
    existing,
    next,
  }: {
    kubectl: string[];
    existing: Pick<ServerState, 'trial_apparmor' | 'controller_images'> | undefined;
    next: ControllerImages;
  },
): Promise<void> => {
  // Executions exist only once a keyed install enabled the controller.
  if (existing?.trial_apparmor === undefined || existing.controller_images === undefined) {
    return;
  }
  const { controller, runtime_sha256 } = existing.controller_images;
  if (isDeepStrictEqual([controller, runtime_sha256], [next.controller, next.runtime_sha256])) {
    return;
  }
  const active = await listActiveExecutions(run, kubectl);
  if (active.length > 0) {
    const ids = active.map((line) => line.split(' ')[1] ?? line);
    throw serverError(
      'EXECUTIONS_ACTIVE',
      `This upgrade changes the controller release, and ${String(ids.length)} execution${ids.length === 1 ? ' is' : 's are'} still active: ${ids.join(', ')}.`,
      'Wait for them to finish, or stop each one with malm execution cancel --evaluation <id> --execution <id>, then run malm server up again.',
      { executions: active.map((line) => line.replace(' ', '/')).join(',') },
    );
  }
};
