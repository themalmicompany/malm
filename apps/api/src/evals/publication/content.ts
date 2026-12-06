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
export const readPublicationBytes = async (
  store: ObjectStore,
  bucket: string,
  reference: z.infer<typeof checkpointReferenceSchema>,
  signal?: AbortSignal,
) => {
  if (reference.bytes > 32 * 1024 ** 2) {
    throw denied();
  }
  const body = await store.readVerified({ bucket, ...reference }, signal);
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
export const reviewedReportFiles = async (
  store: ObjectStore,
  bucket: string,
  prefix: string,
  source: z.infer<typeof checkpointReferenceSchema>,
  approval: z.infer<typeof publishReportSchema>,
  secrets: string[],
) => {
  const manifest = workerCaptureManifestSchema.parse(
    parseJson((await readPublicationBytes(store, bucket, source)).toString('utf8')),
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
  const output: { name: string; body: Buffer }[] = [];
  for (const file of approval.files) {
    if (
      !/^results\/revisions\/[a-zA-Z0-9-]+\/(?:report\.html|results\.json|traces\/[a-zA-Z0-9-]+\.json)$/u.test(
        file.path,
      ) ||
      !file.path.endsWith(`/${file.name}`) ||
      !manifest.files.some(
        (item) =>
          item.path === file.path && item.sha256 === file.sha256 && item.bytes === file.bytes,
      )
    ) {
      throw denied();
    }
    const body = await readPublicationBytes(store, bucket, {
      key: `${prefix}/objects/${file.sha256}`,
      bytes: file.bytes,
      sha256: file.sha256,
    });
    checkPublicContent(body, secrets);
    if (file.name === 'results.json') {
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
    } else if (file.name.startsWith('traces/')) {
      const trace = evaluationTraceArtifactSchema.parse(parseJson(body.toString('utf8')));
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
    }
    output.push({ name: file.name, body });
  }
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
  checkPublicContent(Buffer.from(JSON.stringify(approval.projection)), secrets);
  return output;
};
export const copyPublication = async (
  store: ObjectStore,
  bucket: string,
  bundle: z.infer<typeof publicationBundleSchema>,
  files: { name: string; body: Buffer }[],
) => {
  const prefix = `publications/${bundle.kind}/${bundle.slug}/${bundle.revision}`;
  for (const file of files) {
    const sha256 = createHash('sha256').update(file.body).digest('hex');
    const staging = `${prefix}/staging/${sha256}`;
    const ref = { bucket, key: staging, bytes: file.body.length, sha256 };
    await store.writeStaging(ref, Readable.from([file.body]));
    await store.seal({ ...ref, key: `${prefix}/files/${file.name}` }, staging);
  }
  return store.putJson(
    { bucket, key: `${prefix}/manifest.json` },
    toJsonValue(publicationBundleSchema.parse(bundle)),
    1024 ** 2,
  );
};
