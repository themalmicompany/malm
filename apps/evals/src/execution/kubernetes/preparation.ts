import { dirname, join } from 'node:path';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import {
  portablePreparationResultSchema,
  controllerPreparationObservationSchema,
  preparationFinishedSchema,
  preparationImageExportSchema,
  controllerPreparationInvocationSchema,
  preparationBeforeLaunchObservationSchema,
  preparedEvalCandidateSchema,
  preparationOptionsFromRequest,
} from '@malm/eval-contracts';
import { readBoundedStdin } from '../../runtime/bounded-stdin.ts';
import { runPreparationRequest } from '../../supervision/preparation/run.ts';
import {
  readResourceFile,
  optionalResourceFile,
  resourceDirectory,
} from '../../preparation/docker/resource-files.ts';
import { finishPreparationDocker } from '../../preparation/docker/finish.ts';
import { optionalControllerFile } from '../../supervision/controller/files.ts';
import { stopPreparationRequest } from '../../supervision/preparation/stop.ts';
import { closeBeforePreparationLaunch } from '../../supervision/preparation/before-launch.ts';
import {
  finishPreparationPod,
  podPreparationObservation,
  preparationPodRunner,
  PreparationPodError,
} from '../../preparation/pod-mode.ts';

const shutdown = new AbortController();
const stop = () => {
  shutdown.abort();
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
try {
  const runner = preparationPodRunner();
  if (runner === 'host' && process.getuid?.() !== 0) {
    throw new Error('Trusted preparation requires its installed root coordinator.');
  }
  const input = await readBoundedStdin(1024 ** 2, 'Preparation invocation exceeds its allowance.');
  const invocation = controllerPreparationInvocationSchema.parse(parseJson(input));
  const request = invocation.request;
  if (request.image_export !== 'oci_v1' || request.frozen_baseline) {
    throw new Error('Portable preparation requires a new owned OCI export.');
  }
  const options = preparationOptionsFromRequest(request);
  const facts = resourceDirectory(options);
  const release = dirname(import.meta.dirname);
  if (invocation.operation === 'observe-before-launch') {
    if (runner === 'pod') {
      throw new PreparationPodError(
        'PREPARATION_POD_OBSERVE_UNAVAILABLE',
        'Pod-mode preparation recovery reads the coordinator pod journal; the systemd before-launch observer is unavailable.',
      );
    }
    const stopped = await closeBeforePreparationLaunch(options);
    process.stdout.write(
      JSON.stringify(
        preparationBeforeLaunchObservationSchema.parse({
          preparation_sha256: canonicalJson(toJsonValue(options)).hash,
          stopped,
        }),
      ) + '\n',
    );
  } else {
    let podReport: { refusal_code?: string; message?: string } = {};
    if (invocation.operation === 'prepare') {
      try {
        await runPreparationRequest(request, release, shutdown.signal, join(facts, 'launch'));
      } catch (error) {
        // Only the controller's UID-checked pod deletion turns this into a
        // terminal result; the pod reports its refusal and never its own stop.
        if (runner === 'pod') {
          podReport = {
            ...(error instanceof PreparationPodError ? { refusal_code: error.code } : {}),
            message: error instanceof Error ? error.message : 'Pod preparation failed.',
          };
          process.stderr.write(JSON.stringify({ error: podReport.message }) + '\n');
        }
      }
    } else {
      if (runner === 'pod') {
        throw new PreparationPodError(
          'PREPARATION_POD_OBSERVE_UNAVAILABLE',
          'Pod-mode preparation recovery reads the coordinator pod journal; the systemd observer is unavailable.',
        );
      }
      await stopPreparationRequest(request, release, join(facts, 'launch'));
    }
    if (runner === 'pod') {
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
          podPreparationObservation(
            options,
            report,
            candidate?.value ?? null,
            exported?.value ?? null,
          ),
        ) + '\n',
      );
    } else {
      await finishPreparationDocker(options);
      const candidate = await optionalControllerFile(
        join(options.directory, 'prepared-candidate.json'),
        preparedEvalCandidateSchema,
      );
      const exported = await optionalResourceFile(
        join(facts, 'image-export.json'),
        preparationImageExportSchema,
      );
      const stopped = await readResourceFile(
        join(facts, 'finished.json'),
        preparationFinishedSchema,
      );
      if (!candidate || !exported) {
        if (
          candidate ||
          exported ||
          stopped.value.preparation_sha256 !== canonicalJson(toJsonValue(options)).hash
        ) {
          throw new Error('Preparation candidate and OCI export are inconsistent.');
        }
        process.stdout.write(
          JSON.stringify(
            controllerPreparationObservationSchema.parse({
              outcome: 'failed',
              stopped: stopped.value,
            }),
          ) + '\n',
        );
      } else {
        if (
          exported.value.candidate_sha256 !== canonicalJson(toJsonValue(candidate.value)).hash ||
          canonicalJson(toJsonValue(exported.value.owner)).hash !==
            canonicalJson(toJsonValue(options.owner)).hash ||
          stopped.value.preparation_sha256 !== canonicalJson(toJsonValue(options)).hash
        ) {
          throw new Error('Portable image differs from its stopped preparation.');
        }
        process.stdout.write(
          JSON.stringify(
            controllerPreparationObservationSchema.parse({
              outcome: 'prepared',
              preparation: portablePreparationResultSchema.parse({
                candidate: candidate.value,
                image_export: exported.value,
                stopped: stopped.value,
              }),
            }),
          ) + '\n',
        );
      }
    }
  }
} catch {
  process.stderr.write(JSON.stringify({ error: 'CONTROLLER_PREPARATION_FAILED' }) + '\n');
  process.exitCode = 1;
} finally {
  process.removeListener('SIGTERM', stop);
  process.removeListener('SIGINT', stop);
}
