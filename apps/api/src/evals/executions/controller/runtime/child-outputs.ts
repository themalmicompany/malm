import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import {
  controllerReportReplySchema,
  controllerSavedGradeReplySchema,
  savedCheckpointLimits,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import type { ChildEnvironmentPod } from '../sandbox/kubernetes-child.ts';
import { saveControllerFact } from '../state.ts';
import type { BoundedChildInput } from './child-input.ts';
import { environmentExporter, exportEnvironmentAnalysis } from './child-environment.ts';
import type { ExportFiles } from './child-environment.ts';
import {
  childRetainedSchema,
  gradeInvocationFilesSchema,
  gradeManifestSchema,
} from './child.schema.ts';
import { ChildRetainError, exportAnalysisOutputs, exportChildOutputs } from './child-staging.ts';

type ExportedPod = Parameters<typeof exportChildOutputs>[1];
/** The report reply contract caps the rendered page itself. */
const reportReplyBytes = 128 * 1024;
/** Every other exported child output is bounded by the action's own disk allocation. */
const childWorkspaceBytes = (diskMiB: number) => diskMiB * 1024 ** 2;

const exportReportOutputs = async (
  exportFiles: ExportFiles,
  pod: ExportedPod,
  output: { reply: unknown; diskMiB: number },
) => {
  const parsed = controllerReportReplySchema.parse(output.reply);
  if (parsed.path !== join(pod.directory, 'report.html')) {
    throw new ChildRetainError('Report reply escapes its private directory; retain the pod.');
  }
  const outputs = [
    {
      path: 'report.html',
      maxBytes: reportReplyBytes,
      sha256: parsed.sha256,
      bytes: parsed.bytes,
    },
    ...(parsed.interactive
      ? [
          {
            path: parsed.interactive.path,
            maxBytes: childWorkspaceBytes(output.diskMiB),
            sha256: parsed.interactive.sha256,
            bytes: parsed.interactive.bytes,
          },
        ]
      : []),
  ];
  const written = await exportFiles(outputs);
  if (parsed.interactive && !written.some((file) => file.path === parsed.interactive?.path)) {
    throw new ChildRetainError('Interactive report export is missing; retain the pod.');
  }
  return written;
};

const readGradeManifest = async (pod: ExportedPod) => {
  try {
    return gradeManifestSchema.parse(
      parseJson(await readFile(join(pod.directory, 'saved-grading.json'), 'utf8')),
    );
  } catch (error) {
    throw new ChildRetainError('Saved grading checkpoint cannot be read; retain the pod.', {
      cause: error,
    });
  }
};

const exportGradeOutputs = async (
  exportFiles: ExportFiles,
  pod: ExportedPod,
  output: { reply: unknown; invocation: object; diskMiB: number },
) => {
  const parsed = controllerSavedGradeReplySchema.parse(output.reply);
  if (parsed.path !== join(pod.directory, 'saved-grading.json')) {
    throw new ChildRetainError('Grading reply escapes its private directory; retain the pod.');
  }
  const checkpoint = await exportFiles([
    {
      path: 'saved-grading.json',
      maxBytes: savedCheckpointLimits.metadata,
      sha256: parsed.sha256,
      bytes: parsed.bytes,
    },
  ]);
  const manifest = await readGradeManifest(pod);
  const source = gradeInvocationFilesSchema.parse(output.invocation);
  const previous = new Set(
    (source.baseline?.files ?? source.source.files).map((file) => file.sha256),
  );
  const outputs = manifest.files
    .filter((file) => !previous.has(file.sha256))
    .map((file) => ({
      path: file.path,
      maxBytes: childWorkspaceBytes(output.diskMiB),
      sha256: file.sha256,
      bytes: file.bytes,
    }));
  const exported = await exportFiles(outputs);
  return [...checkpoint, ...exported];
};

type FinishedPod = ExportedPod & {
  journal: string;
  environment?: ChildEnvironmentPod | undefined;
};

const exportEntryOutputs = async (
  config: ExecutionControllerConfig,
  pod: FinishedPod,
  run: { input: BoundedChildInput; stdout: string; diskMiB: number },
) => {
  const { entry, invocation } = run.input;
  const { environment } = pod;
  const exportFiles: ExportFiles = environment
    ? environmentExporter(config, { ...pod, environment })
    : (outputs) => exportChildOutputs(config, pod, outputs);
  if (entry === 'controller-analysis.js' || entry === 'controller-analysis-prepare.js') {
    const preparing = entry === 'controller-analysis-prepare.js';
    return environment
      ? exportEnvironmentAnalysis(exportFiles, pod.directory, preparing)
      : exportAnalysisOutputs(config, pod, preparing);
  }
  if (entry === 'controller-report.js') {
    return exportReportOutputs(exportFiles, pod, {
      reply: parseJson(run.stdout),
      diskMiB: run.diskMiB,
    });
  }
  if (entry !== 'linear-inspector.js') {
    return exportGradeOutputs(exportFiles, pod, {
      reply: parseJson(run.stdout),
      invocation,
      diskMiB: run.diskMiB,
    });
  }
  return [];
};

/** Exports a finished pod child's proven outputs and journals what was written. */
export const exportPodChildOutputs = async (
  config: ExecutionControllerConfig,
  pod: FinishedPod,
  run: { input: BoundedChildInput; stdout: string; diskMiB: number },
) => {
  const written = await exportEntryOutputs(config, pod, run);
  if (written.length > 0) {
    await saveControllerFact(join(pod.journal, 'outputs.json'), {
      files: written,
      observed_at: new Date().toISOString(),
    });
  }
};

/** The pod holds unproven output: journal the fact so no later stop site deletes it. */
export const journalRetainedPod = async (pod: { journal: string }, error: ChildRetainError) => {
  await saveControllerFact(
    join(pod.journal, 'retained.json'),
    childRetainedSchema.parse({
      reason: error.message,
      observed_at: new Date().toISOString(),
    }),
  );
};
