import {
  linearObservationErrorCode,
  runLinearInspector,
} from '../../observation/linear/inspector.ts';
import { childPodGreeting } from './child-profile.ts';

try {
  const uid = process.getuid?.();
  if (process.env['MALM_CHILD_POD'] === '1') {
    // The controller verifies the /32 egress policy and the 128-pid node limit; the
    // child proves its 256 MiB profile and the absence of a ServiceAccount token.
    const greeting = await childPodGreeting({
      module: import.meta.url,
      uid,
      env: process.env,
      profiles: ['inspector'],
    });
    process.stdout.write(greeting.greeting + '\n');
  }
  const { stdout } = await runLinearInspector({
    uid,
    environment: Object.keys(process.env),
    stream: process.stdin,
  });
  process.stdout.write(stdout);
} catch (error) {
  process.stderr.write(JSON.stringify({ error: linearObservationErrorCode(error) }) + '\n');
  process.exitCode = 1;
}
