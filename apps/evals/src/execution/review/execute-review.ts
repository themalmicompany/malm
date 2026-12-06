import { parseForwardedReviewer, forwardedReviewerEnvironment } from './forwarding/environment.ts';
import { execFile } from 'node:child_process';
import { v4 as randomUUID } from 'uuid';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseJson } from '@malm/contracts';
import { createDiagnosticRedactor } from '../../evidence/utils/diagnostic-redactor.ts';
import { acquireReviewCredentials } from './credentials.ts';
import { readReviewerLogs } from './read-reviewer-logs.ts';
import { ReviewCleanupError, openReviewNetwork } from './runtime/network.ts';
import { reviewTimeouts } from './limits.ts';
import { watchReviewSubmissions } from './watch-submissions.ts';
import { forwardedReviewerLifecycle } from './forwarding/lifecycle.ts';
import {
  reviewBackendResultSchema,
  type ReviewExecutionInput,
  type ReviewBackendResult,
} from './review-runtime.schema.ts';

const execute = promisify(execFile);

/** Execute one fresh reviewer; retain only redacted protocol output and selected native logs. */
export const executeReview = async (input: ReviewExecutionInput): Promise<ReviewBackendResult> => {
  const forwarded = parseForwardedReviewer(input);
  const scratch = await mkdtemp(join(tmpdir(), 'malm-review-attempt-'));
  const container = `malm-reviewer-${randomUUID()}`;
  const lifecycle = forwardedReviewerLifecycle(input, container, forwarded !== undefined);
  let credentials: Awaited<ReturnType<typeof acquireReviewCredentials>> | undefined;
  let network: Awaited<ReturnType<typeof openReviewNetwork>> | undefined;
  let created = false,
    started = false;
  let executionSafe = true;
  let preserveContainer = false;
  let capturedOutput = '';
  const capturedLogs: string[] = [];
  let result: ReviewBackendResult;
  let cleanupError: string | undefined;
  const cleanupOptions = { timeout: reviewTimeouts.cleanup * 1000 };
  const abort = () => {
    void execute('docker', ['stop', '--time', '10', container], cleanupOptions).catch(
      () => undefined,
    );
  };
  try {
    credentials = acquireReviewCredentials(input.reviewer, input.credential);
    input.signal?.throwIfAborted();
    await mkdir(join(scratch, 'review'), { mode: 0o700 });
    await mkdir(join(scratch, 'request'), { mode: 0o700 });
    if (input.submissions) {
      await writeFile(
        join(scratch, 'request/judgment-schema.json'),
        JSON.stringify(input.submissions.schema),
        { mode: 0o600 },
      );
    }
    await writeFile(
      join(scratch, 'request/request.json'),
      JSON.stringify({
        agent: input.reviewer.kind === 'claude' ? 'claude-code' : input.reviewer.kind,
        model: input.reviewer.model,
        version: input.runtime.client_version,
        prompt: input.prompt,
        schema: input.schema,
        reasoning_effort: input.reasoningEffort ?? null,
      }),
      { mode: 0o600 },
    );
    network = await openReviewNetwork(input.runtime, input.reviewer, forwarded);
    const args = [
      'create',
      '--name',
      container,
      '--network',
      network.network,
      '--log-driver',
      'local',
      '--log-opt',
      'max-size=1m',
      '--log-opt',
      'max-file=2',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '256',
      '--memory',
      '2g',
      '--memory-swap',
      '2g',
      '--cpus',
      '2',
      '--user',
      `${String(process.getuid?.() ?? 1000)}:${String(process.getgid?.() ?? 1000)}`,
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=512m',
      '--mount',
      `type=bind,src=${input.snapshot},dst=/evidence,readonly`,
      '--mount',
      `type=bind,src=${join(scratch, 'request')},dst=/request,readonly`,
      '--mount',
      `type=bind,src=${join(scratch, 'review')},dst=/review`,
    ];
    if (input.runId) {
      args.push('--label', `com.malm.evaluation-run=${input.runId}`);
    }
    if (forwarded) {
      Object.assign(
        credentials.environment,
        forwardedReviewerEnvironment(input.reviewer, forwarded.base_url, input.credential),
      );
    }
    const environment = { ...process.env, ...credentials.environment };
    for (const name of Object.keys(credentials.environment)) {
      args.push('--env', name);
    }
    for (const name of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      args.push('--env', `${name}=${forwarded ? '' : 'http://model-egress:3128'}`);
    }
    args.push(
      '--env',
      'NO_PROXY=',
      '--env',
      'no_proxy=',
      input.runtime.image_id,
      'python',
      '/opt/malm/review-adapter.py',
    );
    await lifecycle.create(() => execute('docker', args, { env: environment }));
    created = true;
    input.signal?.addEventListener('abort', abort, { once: true });
    input.signal?.throwIfAborted();
    await lifecycle.start(() => execute('docker', ['start', container]));
    started = true;
    if (input.signal?.aborted) {
      await execute('docker', ['stop', '--time', '10', container], cleanupOptions);
    }
    const completion = execute(
      'docker',
      ['wait', container],
      input.signal ? { signal: input.signal } : {},
    );
    const exit = input.submissions
      ? await watchReviewSubmissions(join(scratch, 'review'), input.submissions, completion)
      : await completion;
    const redact = createDiagnosticRedactor(credentials.secrets, 'structured');
    const captured = await execute('docker', ['logs', container], { maxBuffer: 16 * 1024 * 1024 });
    capturedOutput = redact(captured.stdout);
    capturedLogs.push(redact(captured.stderr));
    if (exit.stdout.trim() !== '0') {
      throw new Error(`The reviewer adapter exited unsuccessfully (${exit.stdout.trim()}).`);
    }
    result = reviewBackendResultSchema.parse(parseJson(captured.stdout.trim()));
    if ('retryable' in result && result.retryable === false) {
      executionSafe = false;
    }
    capturedOutput = redact(result.output);
    capturedLogs.push(...(await readReviewerLogs(join(scratch, 'review'))).map(redact));
    result = {
      ...result,
      output: redact(result.output),
      error: result.error ? redact(result.error) : null,
      logs: capturedLogs,
    };
    result = input.signal?.aborted
      ? { ...result, status: 'cancelled', error: 'Reviewing was cancelled.' }
      : result;
  } catch (error) {
    if (started) {
      const stopped = await execute(
        'docker',
        ['stop', '--time', '10', container],
        cleanupOptions,
      ).then(
        () => true,
        () => false,
      );
      if (!stopped) {
        executionSafe = false;
        preserveContainer = true;
      }
    }
    result = {
      status: input.signal?.aborted ? 'cancelled' : 'error',
      output: capturedOutput,
      usage: {},
      logs: capturedLogs,
      ...(!executionSafe || error instanceof ReviewCleanupError ? { retryable: false } : {}),
      error: !executionSafe
        ? `Reviewer stop could not be confirmed. Preserve scratch directory ${scratch} and container ${container}; verify termination before retrying.`
        : error instanceof Error
          ? createDiagnosticRedactor(credentials?.secrets ?? [input.credential])(error.message)
          : 'The reviewer could not complete. Preserve the saved attempt and check the pinned runtime.',
    };
  } finally {
    input.signal?.removeEventListener('abort', abort);
    try {
      if (created && !preserveContainer) {
        await execute('docker', ['rm', '--force', container], cleanupOptions).catch(() => {
          preserveContainer = true;
          cleanupError = `Reviewer cleanup could not confirm removal of container ${container}. Preserve scratch directory ${scratch}; verify termination before retrying.`;
        });
      }
      await network?.close(preserveContainer).catch((error: Error) => {
        cleanupError = [cleanupError, error.message].filter(Boolean).join(' ');
      });
    } finally {
      if (!(await lifecycle.settle(created && !preserveContainer))) {
        preserveContainer = true;
        cleanupError ??=
          'Reviewer Docker operation is unsettled; preserve private scratch and ownership.';
      }
      if (!preserveContainer && (executionSafe || !credentials)) {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }
  return cleanupError
    ? {
        ...result,
        status: 'error',
        retryable: false,
        error: [result.error, cleanupError].filter(Boolean).join(' '),
      }
    : result;
};
