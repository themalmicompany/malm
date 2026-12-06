import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { parseJson, isJsonObject, ApiError } from '@malm/contracts';
import {
  expectedMtestObservationFinding,
  reviewAttemptSchema,
  judgeEvidenceManifestSchema,
  inputPathSchema,
  mtestObservationEvidencePaths,
  mtestObservationIssueId,
  mtestObservationSourcesCollide,
} from '@malm/eval-contracts';
import type {
  Grade,
  TrialRecord,
  EvalConfig,
  workerCheckpointSchema,
  JudgeEvidenceManifest,
  judgeCitationSchema,
  checkpointFileSchema,
} from '@malm/eval-contracts';
import type { ObjectStore } from '@malm/object-storage';
import {
  retainedFrozenChecksSchema,
  retainedGradingIdSchema,
  retainedGradingChunkSchema,
} from './grading/frozen-checks.schema.ts';
const invalid = () =>
  new ApiError(
    409,
    'TRIAL_CHECKPOINT_GRADE_INVALID',
    'Retained grading does not match its frozen trial evidence.',
  );
const decodeJson = (bytes: Buffer) => {
  try {
    return parseJson(bytes.toString('utf8'));
  } catch {
    throw invalid();
  }
};
export const verifyRetainedGrading = async (options: {
  store: ObjectStore;
  bucket: string;
  prefix: string;
  org_id: string;
  manifest: Pick<
    z.infer<typeof workerCheckpointSchema>,
    'files' | 'config_sha256' | 'input_sha256'
  >;
  grade: Grade;
  trial: TrialRecord;
  config: EvalConfig;
  signal: AbortSignal;
  citationBudget?: { remaining: number };
}) => {
  const { store, bucket, prefix, org_id, manifest, grade, trial, config, signal } = options;
  const citationBudget = options.citationBudget ?? { remaining: 128 };
  const basis = grade.basis,
    scenario = config.scenarios.find((item) => item.id === trial.scenario_id);
  if (
    !scenario ||
    !basis ||
    grade.execution_id !== trial.execution_id ||
    grade.trial_id !== trial.trial_id ||
    basis.task_execution_id !== (trial.harbor_trial_id ?? null) ||
    !isDeepStrictEqual(grade.checks.requirements, scenario.requirements ?? []) ||
    !isDeepStrictEqual(
      grade.reviews.map((item) => ({
        id: item.expectation_id,
        expectation: item.expectation,
      })),
      (scenario.expectations ?? []).map((expectation) => ({
        id: expectation.id,
        expectation: expectation.text,
      })),
    )
  ) {
    throw invalid();
  }
  const fileAt = (path: string, sha256?: string, bytes?: number) => {
    if (!inputPathSchema.safeParse(path).success) {
      throw invalid();
    }
    const file = manifest.files.find((item) => item.path === path);
    if (
      !file ||
      (sha256 !== undefined && file.sha256 !== sha256) ||
      (bytes !== undefined && file.bytes !== bytes)
    ) {
      throw invalid();
    }
    return file;
  };
  const verified = new Set<string>();
  const verifyFile = async (file: z.infer<typeof checkpointFileSchema>) => {
    const key = `${prefix}/objects/${file.sha256}`,
      identity = `${file.sha256}:${String(file.bytes)}`;
    if (!verified.has(identity)) {
      await store.verify({ bucket, key, ...file }, signal);
      verified.add(identity);
    }
    return key;
  };
  const read = async <T extends z.ZodType>(path: string, schema: T, sha256?: string) => {
    const file = fileAt(path, sha256);
    if (file.bytes > 1024 ** 2) {
      throw invalid();
    }
    const key = await verifyFile(file);
    return store.readJson({ bucket, key }, schema, 1024 ** 2, signal);
  };
  const sourceBytes = async (path: string) => {
    const file = fileAt(path);
    if (file.bytes > 1024 ** 2) {
      throw invalid();
    }
    const stream = await store.readVerified(
      { bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
      signal,
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const value of stream) {
      const chunk = retainedGradingChunkSchema.parse(value);
      bytes += chunk.byteLength;
      if (bytes > 1024 ** 2) {
        stream.destroy();
        throw invalid();
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };
  const citation = async (
    ref: z.infer<typeof judgeCitationSchema>,
    snapshot: JudgeEvidenceManifest,
    directory: string,
  ) => {
    if (citationBudget.remaining-- <= 0) {
      throw invalid();
    }
    const source = snapshot.sources.find((item) => item.source_id === ref.source_id);
    if (!source || source.status !== 'available') {
      throw invalid();
    }
    if (ref.line !== null && source.format === 'binary') {
      throw invalid();
    }
    if (
      ref.pointer !== null &&
      (source.format !== 'json' ||
        (ref.pointer !== '' && !ref.pointer.startsWith('/')) ||
        /~(?:[^01]|$)/u.test(ref.pointer))
    ) {
      throw invalid();
    }
    if (ref.line !== null) {
      const file = fileAt(`${directory}/${source.path}`);
      const stream = await store.readVerified(
        { bucket, key: `${prefix}/objects/${file.sha256}`, ...file },
        signal,
      );
      let count = 0,
        bytes = 0,
        last: number | undefined;
      for await (const value of stream) {
        const chunk = retainedGradingChunkSchema.parse(value);
        bytes += chunk.byteLength;
        if (chunk.byteLength) {
          last = chunk.at(-1);
        }
        for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) {
          count++;
        }
      }
      if (bytes > 0 && last !== 10) {
        count++;
      }
      if (ref.line > count) {
        throw invalid();
      }
    }
    if (ref.pointer !== null) {
      const bytes = await sourceBytes(`${directory}/${source.path}`);
      let value = decodeJson(bytes);
      for (const part of ref.pointer === '' ? [] : ref.pointer.slice(1).split('/')) {
        const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
        const next = Array.isArray(value)
          ? /^(?:0|[1-9]\d*)$/u.test(key)
            ? value[Number(key)]
            : undefined
          : isJsonObject(value) && Object.hasOwn(value, key)
            ? value[key]
            : undefined;
        if (next === undefined) {
          throw invalid();
        }
        value = next;
      }
    }
  };
  let snapshot: JudgeEvidenceManifest | undefined;
  let directory: string | undefined;
  if (basis.evidence) {
    directory = basis.evidence.path;
    const parts = directory.split('/');
    if (
      parts.length !== 4 ||
      parts[0] !== 'judgments' ||
      parts[1] !== trial.trial_id ||
      !retainedGradingIdSchema.safeParse(parts[2]).success ||
      parts[3] !== 'evidence'
    ) {
      throw invalid();
    }
    snapshot = await read(
      `${directory}/manifest.json`,
      judgeEvidenceManifestSchema,
      basis.evidence.sha256,
    );
    if (snapshot.execution_id !== grade.execution_id || snapshot.trial_id !== trial.trial_id) {
      throw invalid();
    }
    for (const source of snapshot.sources) {
      if (source.status !== 'available') {
        continue;
      }
      const file = fileAt(`${directory}/${source.path}`, source.sha256, source.bytes);
      await verifyFile(file);
    }
  }
  if (basis.checks) {
    if (
      !basis.evidence ||
      !trial.harbor_trial_id ||
      basis.checks.path !==
        `judgments/${trial.trial_id}/executions/${trial.harbor_trial_id}/checks.json`
    ) {
      throw invalid();
    }
    const frozen = await read(basis.checks.path, retainedFrozenChecksSchema, basis.checks.sha256);
    if (
      frozen.task_execution_id !== basis.task_execution_id ||
      frozen.task_outcome !== basis.task_outcome ||
      frozen.evidence_sha256 !== basis.evidence.sha256 ||
      !isDeepStrictEqual(frozen.checks.requirements, grade.checks.requirements) ||
      frozen.checks.findings.length !== grade.checks.findings.length ||
      !isDeepStrictEqual(
        frozen.checks.findings.map((finding) => finding.requirement_id),
        grade.checks.findings.map((finding) => finding.requirement_id),
      )
    ) {
      throw invalid();
    }
    const observationIds = new Set(
      (scenario.requirements ?? [])
        .filter((requirement) => requirement.kind === 'linear-observation')
        .map((requirement) => requirement.id),
    );
    let receipts:
      | {
          before: ReturnType<typeof parseJson>;
          after: ReturnType<typeof parseJson>;
        }
      | undefined;
    if (observationIds.size) {
      const paths = mtestObservationEvidencePaths(basis.evidence.path);
      if (
        snapshot &&
        !mtestObservationSourcesCollide(snapshot.sources) &&
        manifest.files.some((file) => file.path === paths.before) &&
        manifest.files.some((file) => file.path === paths.after)
      ) {
        const decode = (bytes: Buffer) => {
          try {
            return parseJson(bytes.toString('utf8'));
          } catch {
            return undefined;
          }
        };
        const [before, after] = await Promise.all([
          sourceBytes(paths.before),
          sourceBytes(paths.after),
        ]);
        const decodedBefore = decode(before);
        const decodedAfter = decode(after);
        if (decodedBefore !== undefined && decodedAfter !== undefined) {
          receipts = { before: decodedBefore, after: decodedAfter };
        }
      }
    }
    if (
      receipts &&
      (!isJsonObject(receipts.before) ||
        receipts.before['config_sha256'] !== manifest.config_sha256 ||
        receipts.before['source_sha256'] !== manifest.input_sha256 ||
        !isJsonObject(receipts.after) ||
        receipts.after['config_sha256'] !== manifest.config_sha256 ||
        receipts.after['source_sha256'] !== manifest.input_sha256)
    ) {
      throw invalid();
    }
    const issueId = mtestObservationIssueId({
      observation: 'observation' in scenario ? scenario.observation : undefined,
      agent_index: trial.coding_agent_index,
      repetition: trial.repetition,
    });
    for (const finding of grade.checks.findings) {
      const original = frozen.checks.findings.find(
        (entry) => entry.requirement_id === finding.requirement_id,
      );
      if (!original) {
        throw invalid();
      }
      if (!observationIds.has(finding.requirement_id)) {
        if (!isDeepStrictEqual(original, finding)) {
          throw invalid();
        }
        continue;
      }
      const expected = expectedMtestObservationFinding({
        requirement_id: finding.requirement_id,
        evidence_directory: basis.evidence.path,
        issue_id: issueId,
        scope: {
          org_id,
          execution_id: trial.execution_id,
          trial_id: trial.trial_id,
          attempt: trial.attempt,
        },
        binding: {
          source_sha256: manifest.input_sha256,
          config_sha256: manifest.config_sha256,
        },
        frozen: original,
        receipts,
      });
      if (!isDeepStrictEqual(expected, finding)) {
        throw invalid();
      }
    }
  } else if (grade.checks.findings.some((finding) => finding.verdict !== 'error')) {
    throw invalid();
  }
  for (const ref of [
    ...grade.checks.findings.flatMap((item) => item.evidence),
    ...grade.reviews.flatMap((item) => item.evidence),
  ]) {
    if (!directory || !ref.path.startsWith(`${directory}/`)) {
      throw invalid();
    }
    fileAt(ref.path);
  }
  for (const review of grade.reviews) {
    if (!review.judgment) {
      continue;
    }
    if (
      !snapshot ||
      !directory ||
      !basis.evidence ||
      !basis.checks ||
      review.judgment.path !==
        `judgments/${trial.trial_id}/${review.judgment.judgment_id}/attempts/${review.judgment.attempt_id}/attempt.json` ||
      directory !== `judgments/${trial.trial_id}/${review.judgment.judgment_id}/evidence`
    ) {
      throw invalid();
    }
    const attempt = await read(review.judgment.path, reviewAttemptSchema, review.judgment.sha256);
    if (
      attempt.status !== 'completed' ||
      attempt.execution_id !== grade.execution_id ||
      attempt.trial_id !== trial.trial_id ||
      attempt.task_execution_id !== basis.task_execution_id ||
      attempt.evidence_sha256 !== basis.evidence.sha256 ||
      attempt.attempt_id !== review.judgment.attempt_id ||
      attempt.judgment_id !== review.judgment.judgment_id ||
      attempt.expectation_id !== review.expectation_id ||
      attempt.expectation !== review.expectation ||
      attempt.expectation_sha256 !==
        createHash('sha256').update(review.expectation).digest('hex') ||
      attempt.judgment.expectation_id !== review.expectation_id ||
      attempt.judgment.grade !== review.grade ||
      attempt.judgment.explanation !== review.explanation
    ) {
      throw invalid();
    }
    for (const reference of attempt.judgment.evidence) {
      await citation(reference, snapshot, directory);
    }
  }
};
