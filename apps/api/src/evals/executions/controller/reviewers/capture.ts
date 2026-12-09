import { join, dirname } from 'node:path';
import { chmod, chown, readdir } from 'node:fs/promises';
import type { z } from 'zod';
import { canonicalJson, toJsonValue, sha256 } from '@malm/contracts';
import { controllerReviewerCaptureSchema } from '@malm/eval-contracts';
import type { controllerSavedReviewerSchema } from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { kubernetesControl } from '../control.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { openCaptureFile } from '../capture/files.ts';

type Reviewer = z.infer<typeof controllerSavedReviewerSchema>;
type ReviewerCapture = z.infer<typeof controllerReviewerCaptureSchema>;

const captureMatchesReviewer = (capture: ReviewerCapture, reviewer: Reviewer) =>
  reviewer.identity &&
  canonicalJson(toJsonValue(capture.identity)).hash ===
    canonicalJson(toJsonValue(reviewer.identity)).hash &&
  capture.directory === join(reviewer.operation.directory, 'reviewer-capture') &&
  capture.files.reduce((total, file) => total + file.bytes, 0) <= 32 * 1024 ** 2;

const verifyCaptureBytes = async (capture: ReviewerCapture) => {
  for (const item of capture.files) {
    const file = await openCaptureFile(capture.directory, item.path, item.bytes);
    try {
      if (sha256(await file.readFile()) !== item.sha256) {
        throw new Error('Retained reviewer capture bytes changed.');
      }
    } finally {
      await file.close();
    }
  }
};

const seal = async (root: string) => {
  for (const item of await readdir(root, { withFileTypes: true })) {
    const file = join(root, item.name);
    if (item.isDirectory()) {
      await seal(file);
    } else if (!item.isFile()) {
      throw new Error('Reviewer capture contains a redirected path.');
    } else {
      await chown(file, 0, 2000);
      await chmod(file, 0o440);
    }
  }
  await chown(root, 0, 2000);
  await chmod(root, 0o550);
};

/** A read-only reader can be retried; the original model execution is never restarted. */
export const captureSavedReviewer = async (
  config: ExecutionControllerConfig,
  reviewer: Reviewer,
  directory: string,
) => {
  const path = join(directory, 'reviewer-captured.json');
  const capture =
    (await optionalControllerFact(path, controllerReviewerCaptureSchema)) ??
    controllerReviewerCaptureSchema.parse(
      await kubernetesControl(config, {
        ...reviewer.operation,
        operation: 'capture-reviewer',
        identity: reviewer.identity ?? undefined,
      }),
    );
  if (!captureMatchesReviewer(capture, reviewer)) {
    throw new Error('Reviewer capture differs from its original stopped disk.');
  }
  await verifyCaptureBytes(capture);
  await seal(capture.directory);
  await chown(dirname(capture.directory), 0, 2000);
  await chmod(dirname(capture.directory), 0o750);
  await saveControllerFact(path, capture);
  return capture;
};
