import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type {
  controllerReviewerCaptureSchema,
  kubernetesPodIdentitySchema,
} from '@malm/eval-contracts';
import { reader } from '../../../supervision/capture/files.ts';
import { createDiagnosticRedactor } from '../../../evidence/utils/diagnostic-redactor.ts';
import { reviewBackendResultSchema } from '../review-runtime.schema.ts';
import type { ReviewExecutionInput } from '../review-runtime.schema.ts';

/** Read every retained capture file, failing if any byte count or digest changed. */
const readRetainedFiles = async (capture: z.infer<typeof controllerReviewerCaptureSchema>) => {
  const files = new Map<string, Buffer>();
  const source = await reader(capture.directory, []);
  try {
    for (const file of capture.files) {
      const bytes = await source.read(file.path);
      if (!bytes || bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
        throw new Error('Retained reviewer recovery bytes changed.');
      }
      files.set(file.path, bytes);
    }
  } finally {
    await source.close();
  }
  return files;
};

/** Convert retained responses and partial submissions without contacting a model or Kubernetes. */
export const recoverKubernetesReview = async (
  input: ReviewExecutionInput,
  identity: z.infer<typeof kubernetesPodIdentitySchema>,
  recovery: {
    capture: z.infer<typeof controllerReviewerCaptureSchema>;
    status: 'cancelled' | 'unknown';
  },
) => {
  const capture = recovery.capture;
  if (
    canonicalJson(toJsonValue(identity)).hash !== canonicalJson(toJsonValue(capture.identity)).hash
  ) {
    throw new Error('Reviewer recovery belongs to another stopped disk.');
  }
  const redact = createDiagnosticRedactor([input.credential], 'structured');
  const files = await readRetainedFiles(capture);
  if (input.submissions) {
    for (let index = 0; index < input.submissions.count; index++) {
      const body = files.get(`submission-${String(index)}.json`);
      if (body) {
        await input.submissions.onSubmission(index, redact(body.toString('utf8')));
      }
    }
  }
  const result = files.get('result.json');
  const response = result
    ? reviewBackendResultSchema.parse(parseJson(result.toString('utf8')))
    : {
        status: recovery.status === 'cancelled' ? ('cancelled' as const) : ('error' as const),
        output: '',
        usage: {},
        logs: [],
        error:
          'The original reviewer stopped without a completed response; retained evidence was recovered without replay.',
      };
  return {
    ...response,
    output: redact(response.output),
    error: response.error ? redact(response.error) : null,
    logs: [...files.entries()]
      .filter(([path]) => /^logs\/[^/]+$/u.test(path))
      .map(([, bytes]) => redact(bytes.toString('utf8'))),
  };
};
