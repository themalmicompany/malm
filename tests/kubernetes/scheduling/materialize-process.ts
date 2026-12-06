import { openDatabase } from '../../../apps/api/src/database/connection.ts';
import { materializeControllerExecution } from '../../../apps/api/src/evals/executions/controller/materialization.ts';
import { resourceIdSchema } from '@malm/contracts';

const connection = process.env['MALM_TEST_CONTROLLER_URL'];
if (!connection || process.env['MALM_KUBERNETES_REHEARSAL'] !== '1') {
  throw new Error('Owned rehearsal credentials are required.');
}
const target = new URL(connection);
if (
  target.hostname !== '127.0.0.1' ||
  target.username !== 'malm_controller' ||
  !target.pathname.startsWith('/malm_kubernetes_')
) {
  throw new Error('Only the isolated controller database is allowed.');
}
const org = resourceIdSchema.parse(process.argv[2]);
const execution = resourceIdSchema.parse(process.argv[3]);
const mode = process.argv[4];
if (mode !== 'one' && mode !== 'finish') {
  throw new Error('Select a bounded fixture mode.');
}
const pool = openDatabase(connection);
try {
  let complete = false;
  while (!complete) {
    const result = await materializeControllerExecution(pool, org, execution);
    if (!result) {
      throw new Error('Fixture materialization is not eligible.');
    }
    process.stdout.write(JSON.stringify(result) + '\n');
    complete = result.complete;
    if (mode === 'one') {
      await new Promise(() => {});
    }
  }
} catch {
  console.error('materialization_process_failed');
  process.exitCode = 1;
} finally {
  await pool.$client.end();
}
