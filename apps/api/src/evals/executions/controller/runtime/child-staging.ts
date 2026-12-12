import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { parseJson } from '@malm/contracts';
import { analysisArtifactLimits } from '@malm/eval-contracts';
import { ChildTransferError, stageRuntimeDirectory } from './compute-inputs.ts';
import type { ChildTransport } from './compute-inputs.ts';
import { childAnalysisOutputSchema } from './child.schema.ts';
import { ChildRetainError, childOutputName, readOutput } from './child-output-stream.ts';
import type { ChildPodTransfer, DeclaredOutput } from './child-output-stream.ts';

export { ChildRetainError, childOutputName, exportTimeout } from './child-output-stream.ts';
export type { ChildPodTransfer } from './child-output-stream.ts';

/** Inputs never reached the pod, so the unverified pod is deleted rather than retained. */
export class ChildStagingError extends Error {
  readonly code = 'CHILD_STAGING_FAILED';

  constructor(message: string, options?: ErrorOptions) {
    super(
      message +
        ' Operator action: retry; the unverified pod is deleted by UID and nothing is retained.',
      options,
    );
    this.name = 'ChildStagingError';
  }
}

export const stageChildInputs = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  signal: AbortSignal,
) => {
  try {
    await stageRuntimeDirectory(
      config,
      {
        pod: { namespace: pod.namespace, name: pod.name, pod_uid: pod.uid },
        source: pod.directory,
        target: pod.directory,
        failure: 'Child input staging failed; the pod never received its invocation.',
        mkdirParents: true,
      },
      signal,
    );
  } catch (error) {
    if (error instanceof ChildStagingError) {
      throw error;
    }
    const detail = error instanceof ChildTransferError ? ' ' + error.detail : '';
    throw new ChildStagingError(
      'Child input staging failed; the pod never received its invocation.' + detail,
      { cause: error },
    );
  }
};

/** Copy only declared outputs back; every write is rooted in the pod directory. */
export const exportChildOutputs = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  outputs: DeclaredOutput[],
) => {
  const written: { path: string; bytes: number; sha256: string }[] = [];
  for (const output of outputs) {
    const target = join(pod.directory, childOutputName(output.path));
    if (!target.startsWith(pod.directory + '/')) {
      throw new ChildRetainError('Child output escapes its private directory.');
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const pending = join(
      dirname(target),
      '.' + basename(output.path) + '.' + randomUUID() + '.pending',
    );
    let observed;
    try {
      observed = await readOutput(config, pod, { output, pending });
    } catch (error) {
      await unlink(pending).catch(() => {});
      throw error;
    }
    if (!observed) {
      continue;
    }
    try {
      await rename(pending, target);
    } catch (error) {
      await unlink(pending).catch(() => {});
      throw new ChildRetainError(
        'Child output could not be published; retain the original pod and journal.',
        { cause: error },
      );
    }
    written.push(observed);
  }
  return written;
};

/**
 * Export only what the analysis entry declared: its preparation record, or the
 * run's output record plus every file in its bounded artifact inventory.
 */
export const exportAnalysisOutputs = async (
  config: ChildTransport,
  pod: ChildPodTransfer,
  preparing: boolean,
) => {
  if (preparing) {
    return exportChildOutputs(config, pod, [
      { path: 'prepared.json', maxBytes: analysisArtifactLimits.metadata },
    ]);
  }
  const [record] = await exportChildOutputs(config, pod, [
    { path: 'analysis-output.json', maxBytes: analysisArtifactLimits.metadata },
  ]);
  if (!record) {
    throw new ChildRetainError('Analysis output record is missing; retain the pod.');
  }
  let parsed;
  try {
    parsed = childAnalysisOutputSchema.parse(
      parseJson(await readFile(join(pod.directory, 'analysis-output.json'), 'utf8')),
    );
  } catch (error) {
    throw new ChildRetainError('Analysis output record cannot be read; retain the pod.', {
      cause: error,
    });
  }
  const prefix = relative(pod.directory, parsed.directory);
  if (!prefix || prefix.startsWith('..') || isAbsolute(prefix)) {
    throw new ChildRetainError('Analysis output escapes its private directory; retain the pod.');
  }
  const exported = await exportChildOutputs(
    config,
    pod,
    parsed.manifest.files.map((file) => ({
      path: join(prefix, file.path),
      maxBytes: analysisArtifactLimits.bytes,
      sha256: file.sha256,
      bytes: file.bytes,
    })),
  );
  return [record, ...exported];
};
