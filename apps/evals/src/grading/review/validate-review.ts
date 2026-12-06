import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { isJsonObject, parseJson } from '@malm/contracts';
import {
  independentJudgmentSchema,
  independentJudgmentSubmissionSchema,
  judgeEvidenceManifestSchema,
  type JudgeEvidenceManifest,
} from '@malm/eval-contracts';
import { resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';

/** Check the manifest and every retained body before deriving facts from a snapshot. */
export const verifyReviewEvidence = async (directory: string, snapshotHash: string) => {
  const manifestBytes = await readFile(join(directory, 'manifest.json'));
  if (evidenceDigest(manifestBytes) !== snapshotHash) {
    throw new Error('The evidence manifest changed after snapshot publication.');
  }
  const manifest = judgeEvidenceManifestSchema.parse(parseJson(manifestBytes.toString('utf8')));
  for (const source of manifest.sources) {
    if (source.status !== 'available') {
      continue;
    }
    const bytes = await readFile(await resolveEvidencePath(directory, source.path));
    if (bytes.length !== source.bytes || evidenceDigest(bytes) !== source.sha256) {
      throw new Error('Evidence changed after snapshot publication.');
    }
  }
  return manifest;
};

type SubmittedReview = z.infer<typeof independentJudgmentSchema>;

const validateAgainstManifest = async (
  review: SubmittedReview,
  expectationId: string,
  directory: string,
  manifest: JudgeEvidenceManifest,
) => {
  if (review.expectation_id !== expectationId) {
    throw new Error('The reviewer returned a different expectation ID.');
  }
  for (const citation of review.evidence) {
    const source = manifest.sources.find((item) => item.source_id === citation.source_id);
    if (!source || source.status !== 'available') {
      throw new Error('The reviewer cited an unknown or unavailable source.');
    }
  }
  for (const source of manifest.sources) {
    if (
      source.status !== 'available' ||
      !review.evidence.some((citation) => citation.source_id === source.source_id)
    ) {
      continue;
    }
    const file = await resolveEvidencePath(directory, source.path);
    const bytes = await readFile(file);
    for (const citation of review.evidence.filter((item) => item.source_id === source.source_id)) {
      if (citation.line !== null) {
        if (source.format === 'binary') {
          throw new Error('Line citations require a textual source.');
        }
        const lines = bytes.toString('utf8').split(/\r?\n/u);
        if (lines.at(-1) === '') {
          lines.pop();
        }
        if (citation.line > lines.length) {
          throw new Error(
            `The cited line does not exist (${source.source_id} line ${String(citation.line)}; that source has ${String(lines.length)} ${lines.length === 1 ? 'line' : 'lines'}).`,
          );
        }
      }
      if (citation.pointer !== null) {
        if (
          source.format !== 'json' ||
          (citation.pointer !== '' && !citation.pointer.startsWith('/')) ||
          /~(?:[^01]|$)/u.test(citation.pointer)
        ) {
          throw new Error('The citation is not a valid JSON pointer for this source.');
        }
        let value = parseJson(bytes.toString('utf8'));
        for (const part of citation.pointer === '' ? [] : citation.pointer.slice(1).split('/')) {
          const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
          const next = Array.isArray(value)
            ? /^(?:0|[1-9]\d*)$/u.test(key)
              ? value[Number(key)]
              : undefined
            : isJsonObject(value) && Object.hasOwn(value, key)
              ? value[key]
              : undefined;
          if (next === undefined) {
            throw new Error('The cited JSON location does not exist.');
          }
          value = next;
        }
      }
    }
  }
  return review;
};

/** Validate the complete frozen snapshot and a fresh submission against the reviewer schema. */
export const validateIndependentReview = async (
  raw: string,
  expectationId: string,
  directory: string,
  snapshotHash: string,
) => {
  const manifest = await verifyReviewEvidence(directory, snapshotHash);
  return validateIndependentSubmission(raw, expectationId, directory, manifest);
};

/** Validate a fresh submission against an already verified snapshot manifest. */
export const validateIndependentSubmission = (
  raw: string,
  expectationId: string,
  directory: string,
  manifest: JudgeEvidenceManifest,
) =>
  validateAgainstManifest(
    independentJudgmentSubmissionSchema.parse(parseJson(raw)),
    expectationId,
    directory,
    manifest,
  );

/** Validate a retained version-5 review, including JSON-pointer citations. */
export const validateReviewAgainstManifest = async (
  raw: string,
  expectationId: string,
  directory: string,
  manifest: JudgeEvidenceManifest,
) =>
  validateAgainstManifest(
    independentJudgmentSchema.parse(parseJson(raw)),
    expectationId,
    directory,
    manifest,
  );
