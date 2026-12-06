import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { z } from 'zod';
import {
  controllerComputeTokenPath,
  controllerReviewerPlacementSchema,
  type controllerSavedJudgeInvocationSchema,
} from '@malm/eval-contracts';
import { parseJson } from '@malm/contracts';
import { evidenceDigest } from '../../../evidence/review/package-evidence.ts';
import { createDiagnosticRedactor } from '../../../evidence/utils/diagnostic-redactor.ts';
import { evaluationRuntimeFile } from '../../../runtime-file.ts';
import { acquireReviewCredentials } from '../credentials.ts';
import { forwardedReviewerEnvironment, parseForwardedReviewer } from '../forwarding/environment.ts';
import { reviewBackendResultSchema } from '../review-runtime.schema.ts';
import type { ReviewExecutionInput, ReviewBackendResult } from '../review-runtime.schema.ts';
import { readReviewerLogs } from '../read-reviewer-logs.ts';
import { recoverKubernetesReview } from './recover.ts';
import { watchReviewSubmissions } from '../watch-submissions.ts';

/** The trusted controller grants the pod; this backend can only attach to that exact runtime. */
export const executeKubernetesReview = async (
  input: ReviewExecutionInput,
  options: {
    directory: string;
    python: string;
    placement: z.infer<typeof controllerReviewerPlacementSchema>;
    recovery?: z.infer<typeof controllerSavedJudgeInvocationSchema>['recovery'];
  },
): Promise<ReviewBackendResult> => {
  const placement = controllerReviewerPlacementSchema.parse(options.placement);
  const forwarding = parseForwardedReviewer(input);
  if (!forwarding || !placement.intent.image.endsWith('@' + input.runtime.image_id)) {
    throw new Error('Kubernetes reviewers require their assigned nonce and pinned reviewer image.');
  }
  if (new URL(forwarding.base_url).protocol === 'https:' && !placement.environment.model_ca) {
    throw new Error(
      'Private reviewer model access requires its assigned public TLS trust certificate.',
    );
  }
  const credentials = acquireReviewCredentials(input.reviewer, input.credential);
  const redact = createDiagnosticRedactor(credentials.secrets, 'structured');
  input.signal?.throwIfAborted();
  if (options.recovery) {
    return recoverKubernetesReview(input, placement.identity, options.recovery);
  }
  const snapshotSha256 = evidenceDigest(await readFile(join(input.snapshot, 'manifest.json')));
  const directory = await mkdtemp(join(options.directory, '.reviewer-'));
  const pending = promisify(execFile)(
    options.python,
    [evaluationRuntimeFile('execution/review/kubernetes/execute.py')],
    {
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: options.directory,
        PYTHONDONTWRITEBYTECODE: '1',
        // An in-cluster token path makes the adapter call load_incluster_config, which
        // reads the API server address from these (as run.ts does for compute).
        ...(placement.environment.kubeconfig === controllerComputeTokenPath
          ? {
              KUBERNETES_SERVICE_HOST: process.env['KUBERNETES_SERVICE_HOST'],
              KUBERNETES_SERVICE_PORT: process.env['KUBERNETES_SERVICE_PORT'],
            }
          : {}),
      },
      maxBuffer: 1024 ** 2,
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  pending.child.stdin?.on('error', () => {
    pending.child.kill('SIGTERM');
  });
  pending.child.stdin?.end(
    JSON.stringify({
      kubernetes: placement.environment,
      scope: placement.scope,
      context_id: placement.context_id,
      intent: placement.intent,
      identity: placement.identity,
      directory,
      snapshot: input.snapshot,
      snapshot_sha256: snapshotSha256,
      request: {
        agent: input.reviewer.kind === 'claude' ? 'claude-code' : input.reviewer.kind,
        model: input.reviewer.model,
        version: input.runtime.client_version,
        prompt: input.prompt,
        schema: input.schema,
        reasoning_effort: input.reasoningEffort ?? null,
      },
      model_environment: {
        ...credentials.environment,
        ...forwardedReviewerEnvironment(input.reviewer, forwarding.base_url, input.credential),
      },
      ...(input.submissions
        ? { submissions: { count: input.submissions.count, schema: input.submissions.schema } }
        : {}),
    }),
  );
  try {
    const completion = pending.then((result) =>
      reviewBackendResultSchema.parse(parseJson(result.stdout)),
    );
    const result = input.submissions
      ? await watchReviewSubmissions(directory, input.submissions, completion)
      : await completion;
    return {
      ...result,
      output: redact(result.output),
      error: result.error ? redact(result.error) : null,
      logs: (await readReviewerLogs(directory)).map(redact),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Unknown reviewer transport error.';
    await writeFile(join(directory, 'transport-error.txt'), redact(detail).slice(0, 65536), {
      mode: 0o600,
      flag: 'wx',
    });
    return {
      status: input.signal?.aborted ? 'cancelled' : 'error',
      output: '',
      usage: {},
      logs: [],
      error:
        'Reviewer transport or evidence capture failed; preserve the granted pod and private scratch.',
      retryable: false,
    };
  }
};
