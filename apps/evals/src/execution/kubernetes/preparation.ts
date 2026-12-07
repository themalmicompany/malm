import { dirname, join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  preparationImageExportSchema,
  controllerPreparationInvocationSchema,
  preparedEvalCandidateSchema,
  preparationOptionsFromRequest,
} from '@malm/eval-contracts';
import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { runPreparationRequest } from '../../supervision/preparation/run.ts';
import {
  optionalResourceFile,
  resourceDirectory,
} from '../../preparation/docker/resource-files.ts';
import { optionalControllerFile } from '../../supervision/controller/files.ts';
import {
  finishPreparationPod,
  podPreparationObservation,
  PreparationPodError,
} from '../../preparation/pod-mode.ts';

const shutdown = new AbortController();
const stop = () => {
  shutdown.abort();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try {
  const input = await readBoundedStdin(1024 ** 2, 'Preparation invocation exceeds its allowance.');
  const invocation = controllerPreparationInvocationSchema.parse(parseJson(input));
  const request = invocation.request;
  if (request.image_export !== 'oci_v1' || request.frozen_baseline) {
    throw new Error('Portable preparation requires a new owned OCI export.');
  }
  const options = preparationOptionsFromRequest(request);
  const facts = resourceDirectory(options);
  const release = dirname(import.meta.dirname);
  if (invocation.operation !== 'prepare') {
    throw new PreparationPodError(
      'PREPARATION_POD_OBSERVE_UNAVAILABLE',
      'Pod-mode preparation recovery reads the coordinator pod journal; only prepare runs here.',
    );
  }
  let podReport: { refusal_code?: string; message?: string } = {};
  try {
    await runPreparationRequest(request, release, shutdown.signal);
  } catch (error) {
    // Only the controller's UID-checked pod deletion turns this into a
    // terminal result; the pod reports its refusal and never its own stop.
    podReport = {
      ...(error instanceof PreparationPodError ? { refusal_code: error.code } : {}),
      message: error instanceof Error ? error.message : 'Pod preparation failed.',
    };
    process.stderr.write(JSON.stringify({ error: podReport.message }) + '\n');
  }
  // A report is prepared only for a clean run; the controller separately
  // checks the exit it observed matches the receipt before it commits.
  const report = await finishPreparationPod(
    options,
    podReport.refusal_code || podReport.message ? podReport : { exit_code: 0 },
  );
  const candidate = await optionalControllerFile(
    join(options.directory, 'prepared-candidate.json'),
    preparedEvalCandidateSchema,
  );
  const exported = await optionalResourceFile(
    join(facts, 'image-export.json'),
    preparationImageExportSchema,
  );
  process.stdout.write(
    JSON.stringify(
      podPreparationObservation(options, report, candidate?.value ?? null, exported?.value ?? null),
    ) + '\n',
  );
} catch {
  process.stderr.write(JSON.stringify({ error: 'CONTROLLER_PREPARATION_FAILED' }) + '\n');
  process.exitCode = 1;
} finally {
  process.removeListener('SIGTERM', stop);
  process.removeListener('SIGINT', stop);
}
