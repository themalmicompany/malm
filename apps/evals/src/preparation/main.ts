import { prepareEvaluation } from './prepare.ts';
import { parseJson } from '@malm/contracts';
import { preparationOptionsFromRequest } from '@malm/eval-contracts';
import { workerPreparationRequestSchema } from '../supervision/assignment.schema.ts';
import { readBoundedStdin } from '../runtime/bounded-stdin.ts';
import { PreparationPodError } from './pod-mode.ts';
try {
  const request = workerPreparationRequestSchema.parse(
    parseJson(await readBoundedStdin(1024 ** 2, 'Preparation request is oversized.')),
  );
  const options = preparationOptionsFromRequest(request);
  const candidate = await prepareEvaluation(request.input_directory, request.config, {
    onProgress: (stage) => {
      process.stderr.write(
        `${JSON.stringify({ malm_preparation_progress: { stage, started_at: new Date().toISOString() } })}\n`,
      );
    },
    environment: request.environment ?? {},
    options,
    protectedAddresses: request.protected_addresses ?? [],
    imageExport: request.image_export,
  });
  process.stdout.write(JSON.stringify(candidate));
} catch (error) {
  process.stderr.write(
    JSON.stringify(
      error instanceof PreparationPodError
        ? { error: error.code, message: error.message }
        : { error: 'PREPARATION_FAILED' },
    ),
  );
  process.exitCode = 1;
}
