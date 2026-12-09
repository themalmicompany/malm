import { join } from 'node:path';
import type { z } from 'zod';
import { analysisArtifactLimits, checkpointFileSchema, trialForId } from '@malm/eval-contracts';
import { freezeAnalysisInput, reserveAnalysisPublication } from '../controller.ts';
import { stageAnalysisInputs } from './inputs.ts';
import { analysisIntentSchema, analysisPreparedSchema } from './controller.schema.ts';
import { runtimeRecord } from './runtime.ts';
import { currentAnalysis, type AnalysisJob, type ObservedAnalysis } from './job.ts';
import { optionalControllerFact, saveControllerFact } from '../../executions/controller/state.ts';
import { runBoundedChild } from '../../executions/controller/runtime/child.ts';
import { childHostProof } from '../../executions/controller/runtime/child-pod.ts';

/** Input evidence is capped at 128 MiB and the declared output at 192 MiB, with headroom. */
export const analysisChildDiskMiB = 384;

type AnalysisIntent = z.infer<typeof analysisIntentSchema>;

const assertOriginalInput = (job: AnalysisJob, frozen: AnalysisIntent) => {
  if (
    frozen.artifact_sha256 !== job.row.artifact_sha256 ||
    frozen.invocation.directory !== job.directory ||
    frozen.invocation.analysis_id !== job.row.id ||
    frozen.invocation.source_sha256 !== job.identity.sha256 ||
    frozen.invocation.settings_sha256 !== job.row.settings_sha256
  ) {
    throw new Error('Analysis frozen input differs from its original allocation.');
  }
};

/** Stage and freeze the input once; a launched analyst never restages it. */
const frozenAnalysisInput = async (job: AnalysisJob, observed: ObservedAnalysis) => {
  const path = join(job.root, 'input.json');
  let frozen = await optionalControllerFact(path, analysisIntentSchema);
  if (!frozen) {
    if (observed.reviewer?.launch_requested) {
      throw new Error('Original frozen analysis input is missing; no model replay is authorized.');
    }
    const invocation = await stageAnalysisInputs(
      job.pool,
      job.store,
      job.config.S3_BUCKET,
      observed,
      job.directory,
      job.prepareSignal,
    );
    if (Buffer.byteLength(JSON.stringify(invocation)) > 900 * 1024) {
      throw new Error('Analysis source metadata exceeds the durable input-record allowance.');
    }
    frozen = { invocation, artifact_sha256: job.row.artifact_sha256 };
    await saveControllerFact(path, frozen);
  }
  assertOriginalInput(job, frozen);
  return frozen;
};

/** Run the preparation child, reserve the publication allowance and freeze the input digest. */
const prepareAnalysisInput = async (job: AnalysisJob, frozen: AnalysisIntent) => {
  await runBoundedChild(
    job.runtime,
    {
      unit: job.unit,
      directory: job.directory,
      entry: 'controller-analysis-prepare.js',
      diskMiB: analysisChildDiskMiB,
      invocation: frozen.invocation,
    },
    job.prepareSignal,
  );
  await childHostProof(job.config, job.unit);
  const prepared = await runtimeRecord(job.directory, 'prepared.json', analysisPreparedSchema);
  const first = frozen.invocation.trials[0];
  const anchor =
    first && trialForId(job.row.execution_id, job.row.source.config, first.entry.trial_id);
  if (!prepared || !first || !anchor) {
    throw new Error('Analysis input preparation failed; no model was launched.');
  }
  const outputBytes = Math.min(
    analysisArtifactLimits.bytes,
    prepared.evidence_bytes +
      2 * (checkpointFileSchema.shape.bytes.maxValue ?? analysisArtifactLimits.bytes),
  );
  // Staging and sealing cost five transfers per file. Allow one verification pass on recovery.
  await reserveAnalysisPublication(
    job.pool,
    job.scope,
    6 * outputBytes + 3 * analysisArtifactLimits.metadata,
    6 * (prepared.evidence_files + 2) + 3,
  );
  await freezeAnalysisInput(job.pool, job.scope, prepared.input_sha256, {
    ...anchor,
    attempt: first.entry.attempt,
  });
  return currentAnalysis(job);
};

/** Freeze and prepare the input once, then return the anchor every later step uses. */
export const prepareAnalysis = async (job: AnalysisJob, observed: ObservedAnalysis) => {
  const frozen = await frozenAnalysisInput(job, observed);
  const current = observed.input_sha256 ? observed : await prepareAnalysisInput(job, frozen);
  if (!current.anchor || !current.input_sha256) {
    throw new Error('Analysis has no frozen source anchor.');
  }
  return { observed: current, anchor: current.anchor, inputSha256: current.input_sha256, frozen };
};

export type PreparedAnalysis = Awaited<ReturnType<typeof prepareAnalysis>>;
