import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { publishReportSchema, checkpointReferenceSchema } from '@malm/eval-contracts';
import {
  canonicalJson,
  toJsonValue,
  parseJson,
  ApiError,
  objectChunkSchema,
} from '@malm/contracts';
import {
  workerCaptureManifestSchema,
  evaluationResultsArtifactSchema,
  evaluationTraceArtifactSchema,
  publicationBundleSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ObjectStore } from '@malm/object-storage';

const denied = () =>
  new ApiError(
    409,
    'PUBLICATION_UNSAFE',
    'Publication content must be reviewed and secret checked.',
  );
export const checkPublicContent = (body: Buffer, secrets: string[]) => {
  const text = body.toString('utf8');
  if (
    !Buffer.from(text).equals(body) ||
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})|(?:authorization|api[_-]?key|password|secret|token)["']?\s*[:=]\s*["']?(?!\[REDACTED\]|<redacted>|null|false|true)[A-Za-z0-9_+/.=-]{12,}/iu.test(
      text,
    )
  ) {
    throw denied();
  }
  for (const secret of secrets.filter(Boolean)) {
    const escaped = secret
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
    if (
      [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), escaped].some(
        (value) => text.includes(value),
      )
    ) {
      throw denied();
    }
  }
};
type CheckpointReference = z.infer<typeof checkpointReferenceSchema>;
type ReportApproval = z.infer<typeof publishReportSchema>;
type CaptureManifest = z.infer<typeof workerCaptureManifestSchema>;
type ApprovedFile = ReportApproval['files'][number];

export const readPublicationBytes = async (
  store: ObjectStore,
  object: CheckpointReference & { bucket: string },
  signal?: AbortSignal,
) => {
  if (object.bytes > 32 * 1024 ** 2) {
    throw denied();
  }
  const body = await store.readVerified(object, signal);
  const chunks: Buffer[] = [];
  try {
    for await (const part of body) {
      chunks.push(Buffer.from(objectChunkSchema.parse(part)));
    }
    return Buffer.concat(chunks);
  } finally {
    body.destroy();
  }
};

type ReportReview = {
  bucket: string;
  prefix: string;
  source: CheckpointReference;
  approval: ReportApproval;
  secrets: string[];
};

/** The approved checkpoint, read back and bound to this execution's prefix and approval. */
const readReviewedManifest = async (store: ObjectStore, review: ReportReview) => {
  const { prefix, source, approval } = review;
  const manifest = workerCaptureManifestSchema.parse(
    parseJson(
      (await readPublicationBytes(store, { bucket: review.bucket, ...source })).toString('utf8'),
    ),
  );
  if (
    prefix !==
      `orgs/${manifest.org_id}/evaluations/${manifest.evaluation_id}/executions/${manifest.execution_id}` ||
    canonicalJson(toJsonValue(manifest)).hash !== approval.source_sha256 ||
    `${prefix}/checkpoints/${approval.source_sha256}/manifest.json` !== source.key ||
    !('redaction_checked' in manifest) ||
    manifest.redaction_checked !== true
  ) {
    throw denied();
  }
  return manifest;
};

const checkApprovedPath = (file: ApprovedFile, manifest: CaptureManifest) => {
  if (
    !/^results\/revisions\/[a-zA-Z0-9-]+\/(?:report\.html|results\.json|traces\/[a-zA-Z0-9-]+\.json)$/u.test(
      file.path,
    ) ||
    !file.path.endsWith(`/${file.name}`) ||
    !manifest.files.some(
      (item) => item.path === file.path && item.sha256 === file.sha256 && item.bytes === file.bytes,
    )
  ) {
    throw denied();
  }
};

const checkResults = (body: Buffer, approval: ReportApproval, manifest: CaptureManifest) => {
  const results = evaluationResultsArtifactSchema.parse(parseJson(body.toString('utf8')));
  if (
    canonicalJson(toJsonValue(results)).hash !==
      canonicalJson(toJsonValue(approval.projection.results)).hash ||
    results.execution.trials.length !== manifest.attempts.length ||
    new Set(results.execution.trials.map((trial) => trial.trial_id)).size !==
      manifest.attempts.length ||
    results.execution.trials.some(
      (trial) =>
        !manifest.attempts.some(
          (attempt) => attempt.trial_id === trial.trial_id && attempt.attempt === trial.attempt,
        ),
    ) ||
    results.execution.execution_id !== manifest.execution_id ||
    results.evaluation_id !== manifest.evaluation_id
  ) {
    throw denied();
  }
};

const checkTrace = (
  file: { name: string; body: Buffer },
  approval: ReportApproval,
  manifest: CaptureManifest,
) => {
  const trace = evaluationTraceArtifactSchema.parse(parseJson(file.body.toString('utf8')));
  if (
    trace.execution_id !== manifest.execution_id ||
    trace.evaluation_id !== manifest.evaluation_id ||
    !approval.projection.results.execution.trials.some(
      (trial) =>
        trial.trial_id === trace.trial_id &&
        trial.attempt === trace.attempt &&
        trial.trace.status === 'available' &&
        trial.trace.path === file.name,
    )
  ) {
    throw denied();
  }
};

/** Read one approved file and check its bytes against secrets and the checkpoint it came from. */
const readReviewedFile = async (
  store: ObjectStore,
  review: ReportReview & { manifest: CaptureManifest },
  file: ApprovedFile,
) => {
  const { approval, manifest } = review;
  checkApprovedPath(file, manifest);
  const body = await readPublicationBytes(store, {
    bucket: review.bucket,
    key: `${review.prefix}/objects/${file.sha256}`,
    bytes: file.bytes,
    sha256: file.sha256,
  });
  checkPublicContent(body, review.secrets);
  if (file.name === 'results.json') {
    checkResults(body, approval, manifest);
  } else if (file.name.startsWith('traces/')) {
    checkTrace({ name: file.name, body }, approval, manifest);
  }
  return { name: file.name, body };
};

const checkApprovedInventory = (approval: ReportApproval) => {
  if (
    !approval.files.some((file) => file.name === 'results.json') ||
    approval.projection.results.execution.trials.some((trial) => {
      const trace = trial.trace;
      return (
        trace.status === 'available' && !approval.files.some((file) => file.name === trace.path)
      );
    })
  ) {
    throw denied();
  }
};

export const reviewedReportFiles = async (store: ObjectStore, review: ReportReview) => {
  const manifest = await readReviewedManifest(store, review);
  const output: { name: string; body: Buffer }[] = [];
  for (const file of review.approval.files) {
    output.push(await readReviewedFile(store, { ...review, manifest }, file));
  }
  checkApprovedInventory(review.approval);
  checkPublicContent(Buffer.from(JSON.stringify(review.approval.projection)), review.secrets);
  return output;
};
export const copyPublication = async (
  store: ObjectStore,
  publication: {
    bucket: string;
    bundle: z.infer<typeof publicationBundleSchema>;
    files: { name: string; body: Buffer }[];
  },
) => {
  const { bucket, bundle } = publication;
  const prefix = `publications/${bundle.kind}/${bundle.slug}/${bundle.revision}`;
  for (const file of publication.files) {
    const sha256 = createHash('sha256').update(file.body).digest('hex');
    const staging = `${prefix}/staging/${sha256}`;
    const ref = { bucket, key: staging, bytes: file.body.length, sha256 };
    await store.writeStaging(ref, Readable.from([file.body]));
    await store.seal({ ...ref, key: `${prefix}/files/${file.name}` }, staging);
  }
  return store.putJson(
    { bucket, key: `${prefix}/manifest.json` },
    toJsonValue(publicationBundleSchema.parse(bundle)),
    { maxBytes: 1024 ** 2 },
  );
};
