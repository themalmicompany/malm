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

type ReviewerPlacement = z.infer<typeof controllerReviewerPlacementSchema>;
type ReviewCredentials = ReturnType<typeof acquireReviewCredentials>;

type KubernetesReviewOptions = {
  directory: string;
  python: string;
  placement: ReviewerPlacement;
  recovery?: z.infer<typeof controllerSavedJudgeInvocationSchema>['recovery'];
};

/** Everything one reviewer pod attempt needs once the assignment checks passed. */
type ReviewAttempt = {
  input: ReviewExecutionInput;
  placement: ReviewerPlacement;
  forwardingBaseUrl: string;
  credentials: ReviewCredentials;
  /** Private scratch directory the adapter writes logs and submissions into. */
  directory: string;
  snapshotSha256: string;
};

const assertAssignedReviewer = (input: ReviewExecutionInput, placement: ReviewerPlacement) => {
  const forwarding = parseForwardedReviewer(input);
  if (!forwarding || !placement.intent.image.endsWith('@' + input.runtime.image_id)) {
    throw new Error('Kubernetes reviewers require their assigned nonce and pinned reviewer image.');
  }
  if (new URL(forwarding.base_url).protocol === 'https:' && !placement.environment.model_ca) {
    throw new Error(
      'Private reviewer model access requires its assigned public TLS trust certificate.',
    );
  }
  return forwarding;
};

/** An in-cluster token path makes the adapter call load_incluster_config, which
 * reads the API server address from these (as run.ts does for compute). */
const inClusterEnvironment = (placement: ReviewerPlacement) =>
  placement.environment.kubeconfig === controllerComputeTokenPath
    ? {
        KUBERNETES_SERVICE_HOST: process.env['KUBERNETES_SERVICE_HOST'],
        KUBERNETES_SERVICE_PORT: process.env['KUBERNETES_SERVICE_PORT'],
      }
    : {};

const startAdapter = (options: KubernetesReviewOptions, signal: AbortSignal | undefined) =>
  promisify(execFile)(
    options.python,
    [evaluationRuntimeFile('execution/review/kubernetes/execute.py')],
    {
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: options.directory,
        PYTHONDONTWRITEBYTECODE: '1',
        ...inClusterEnvironment(options.placement),
      },
      maxBuffer: 1024 ** 2,
      ...(signal ? { signal } : {}),
    },
  );

const adapterRequest = ({
  input,
  placement,
  forwardingBaseUrl,
  credentials,
  directory,
  snapshotSha256,
}: ReviewAttempt) =>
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
    // Only the controller-side Python sees this; the pod gets it as the grant header.
    ...(placement.environment.plan_auth ? { plan_grant: input.credential } : {}),
    model_environment: {
      ...credentials.environment,
      ...forwardedReviewerEnvironment(input.reviewer, forwardingBaseUrl, input.credential),
    },
    ...(input.submissions
      ? { submissions: { count: input.submissions.count, schema: input.submissions.schema } }
      : {}),
  });

const awaitReview = async (
  run: ReviewAttempt,
  pending: ReturnType<typeof startAdapter>,
  redact: (text: string) => string,
): Promise<ReviewBackendResult> => {
  const { input, directory } = run;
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
};

const recordTransportFailure = async (
  run: ReviewAttempt,
  error: unknown,
  redact: (text: string) => string,
): Promise<ReviewBackendResult> => {
  const detail = error instanceof Error ? error.message : 'Unknown reviewer transport error.';
  await writeFile(join(run.directory, 'transport-error.txt'), redact(detail).slice(0, 65536), {
    mode: 0o600,
    flag: 'wx',
  });
  return {
    status: run.input.signal?.aborted ? 'cancelled' : 'error',
    output: '',
    usage: {},
    logs: [],
    error:
      'Reviewer transport or evidence capture failed; preserve the granted pod and private scratch.',
    retryable: false,
  };
};

/** The trusted controller grants the pod; this backend can only attach to that exact runtime. */
export const executeKubernetesReview = async (
  input: ReviewExecutionInput,
  options: KubernetesReviewOptions,
): Promise<ReviewBackendResult> => {
  const placement = controllerReviewerPlacementSchema.parse(options.placement);
  const forwarding = assertAssignedReviewer(input, placement);
  const credentials = acquireReviewCredentials(
    input.reviewer,
    input.credential,
    placement.environment.plan_auth !== undefined,
  );
  const redact = createDiagnosticRedactor(credentials.secrets, 'structured');
  input.signal?.throwIfAborted();
  if (options.recovery) {
    return recoverKubernetesReview(input, placement.identity, options.recovery);
  }
  const run: ReviewAttempt = {
    input,
    placement,
    forwardingBaseUrl: forwarding.base_url,
    credentials,
    snapshotSha256: evidenceDigest(await readFile(join(input.snapshot, 'manifest.json'))),
    directory: await mkdtemp(join(options.directory, '.reviewer-')),
  };
  const pending = startAdapter({ ...options, placement }, input.signal);
  pending.child.stdin?.on('error', () => {
    pending.child.kill('SIGTERM');
  });
  pending.child.stdin?.end(adapterRequest(run));
  try {
    return await awaitReview(run, pending, redact);
  } catch (error) {
    return recordTransportFailure(run, error, redact);
  }
};
