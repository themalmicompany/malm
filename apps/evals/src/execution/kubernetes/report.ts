import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseJson, sha256 } from '@malm/contracts';
import {
  controllerReportInvocationSchema,
  controllerReportReplySchema,
} from '@malm/eval-contracts';
import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { atomicFile } from '../../storage/io/atomic-file.ts';
import { renderControllerReport } from '../../results/html/render-controller-report.ts';
import { boundedRuntimeScope } from './bounded-scope.ts';
import { childPodGreeting, isCredentialFreeChild } from './child-profile.ts';
import { renderInteractiveControllerReport } from '../../results/interactive/interactive-report.ts';

const uid = process.getuid ? process.getuid() : undefined;
try {
  if (!isCredentialFreeChild(uid, Object.keys(process.env))) {
    throw new Error('Offline reporting requires its unprivileged credential-free profile.');
  }
  const pod = process.env['MALM_CHILD_POD'] === '1';
  let limits: Awaited<ReturnType<typeof boundedRuntimeScope>>;
  if (pod) {
    const greeting = await childPodGreeting({ module: import.meta.url, uid, env: process.env });
    process.stdout.write(greeting.greeting + '\n');
    limits = greeting;
  } else {
    limits = await boundedRuntimeScope();
    const interfaces = (await readFile('/proc/self/net/dev', 'utf8'))
      .split('\n')
      .filter((line) => line.includes(':'))
      .map((line) => line.split(':')[0]?.trim());
    if (interfaces.some((name) => name !== 'lo')) {
      throw new Error('Offline reporting requires its private network namespace.');
    }
  }
  const text = await readBoundedStdin(1024 ** 2, 'Report metadata exceeds its allowance.');
  const input = controllerReportInvocationSchema.parse(parseJson(text));
  const output = await renderControllerReport(input.summary);
  const bytes = Buffer.from(output);
  if (bytes.length > 128 * 1024) {
    throw new Error('Parent summary exceeds its metadata allowance.');
  }
  const path = join(input.directory, 'report.html');
  await atomicFile(path, output, true);
  if (sha256(await readFile(path)) !== sha256(bytes)) {
    throw new Error('Saved summary changed.');
  }
  let interactive;
  if (input.interactive) {
    const html = Buffer.from(
      await renderInteractiveControllerReport(input.directory, input.summary),
    );
    interactive = {
      path: 'interactive-report.html',
      bytes: html.length,
      sha256: sha256(html),
    };
    controllerReportReplySchema.shape.interactive.parse(interactive);
    await atomicFile(join(input.directory, interactive.path), html, true);
  }
  process.stdout.write(
    JSON.stringify(
      controllerReportReplySchema.parse({
        path,
        bytes: bytes.length,
        sha256: sha256(bytes),
        ...(interactive ? { interactive } : {}),
        resources: {
          ...limits.bounds,
          memory_peak: (await readFile(join(limits.cgroup, 'memory.peak'), 'utf8')).trim(),
        },
      }),
    ) + '\n',
  );
} catch {
  process.stderr.write(JSON.stringify({ error: 'CONTROLLER_REPORT_FAILED' }) + '\n');
  process.exitCode = 1;
}
