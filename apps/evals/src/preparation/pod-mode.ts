import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerPreparationObservationSchema,
  portablePreparationResultSchema,
  preparationPodFinishedSchema,
} from '@malm/eval-contracts';
import type {
  preparationImageExportSchema,
  preparedEvalCandidateSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import { preparationOptionsSchema } from './prepare.schema.ts';
import type { PreparationOptions } from './prepare.schema.ts';
import {
  optionalResourceFile,
  resourceDirectory,
  sealResourceFile,
} from './docker/resource-files.ts';

/** The coordinator selects its container backend explicitly; the default stays host. */
export const preparationPodRunnerEnvironment = 'MALM_PREPARATION_CONTAINER_RUNNER';

/** The controller passes the private registry host; runtime images resolve there by digest. */
export const preparationPodRegistryHostEnvironment = 'MALM_PREPARATION_REGISTRY_HOST';

export type PreparationPodRunner = 'host' | 'pod';

export class PreparationPodError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PreparationPodError';
    this.code = code;
  }
}

/**
 * The host of the controller's private registry. It is a host, never a
 * credential, and cloud and local deployments differ only in its value.
 */
export const preparationPodRegistryHost = (environment: NodeJS.ProcessEnv = process.env) => {
  const host = environment[preparationPodRegistryHostEnvironment]?.trim();
  if (!host) {
    throw new PreparationPodError(
      'PREPARATION_POD_REGISTRY_UNCONFIGURED',
      `Pod-mode preparation requires ${preparationPodRegistryHostEnvironment} from the controller.`,
    );
  }
  return host;
};

/**
 * Pod mode is passed by the controller, never inferred from the uid. An unknown
 * value fails closed instead of silently using host Docker or systemd.
 */
export const preparationPodRunner = (
  environment: NodeJS.ProcessEnv = process.env,
): PreparationPodRunner => {
  const value = environment[preparationPodRunnerEnvironment]?.trim();
  if (!value || value === 'host') {
    return 'host';
  }
  if (value === 'pod') {
    return 'pod';
  }
  throw new PreparationPodError(
    'PREPARATION_POD_RUNNER_INVALID',
    `${preparationPodRunnerEnvironment} must be host or pod.`,
  );
};

/** Every Docker-backed step refuses before it can reach a socket or spawn Docker. */
export const preparationPodContainersUnavailable = () =>
  new PreparationPodError(
    'PREPARATION_POD_CONTAINERS_UNAVAILABLE',
    'Pod-mode preparation has no host Docker socket: a run outside its preparation context cannot start, and image builds and Docker image exports stay unavailable until B2 lands.',
  );

/**
 * A pod-mode preparation has no systemd slice, drain or stop receipt. The
 * controller proves the stop from the UID-checked pod deletion, so the pod
 * reports only the preparation hash and its refusal; the controller records the
 * exit it observed.
 */
export const finishPreparationPod = async (
  input: PreparationOptions,
  report: { exit_code?: number | null; refusal_code?: string; message?: string } = {},
) => {
  const preparation = preparationOptionsSchema.parse(input);
  const directory = resourceDirectory(preparation);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const existing = await optionalResourceFile(
    join(directory, 'finished.json'),
    preparationPodFinishedSchema,
  );
  if (existing) {
    return existing.value;
  }
  return (
    await sealResourceFile(join(directory, 'finished.json'), preparationPodFinishedSchema, {
      schema_version: 1,
      preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
      exit_code: report.exit_code ?? null,
      ...(report.refusal_code ? { refusal_code: report.refusal_code } : {}),
      ...(report.message ? { message: report.message.slice(0, 1024) } : {}),
    })
  ).value;
};

/**
 * Turn the coordinator's sealed report and any exported image into the one
 * observation the controller reads. The report is the pod's own claim; only a
 * clean zero exit with an image is prepared, and the controller separately
 * checks that exit against what it observed and against the UID-checked stop
 * proof before it commits.
 */
export const podPreparationObservation = (
  preparation: PreparationOptions,
  report: z.infer<typeof preparationPodFinishedSchema>,
  candidate: z.infer<typeof preparedEvalCandidateSchema> | null,
  exported: z.infer<typeof preparationImageExportSchema> | null,
) => {
  if (report.preparation_sha256 !== canonicalJson(toJsonValue(preparation)).hash) {
    throw new Error('Preparation receipt differs from its request.');
  }
  if (!candidate || !exported) {
    if (candidate || exported) {
      throw new Error('Preparation candidate and OCI export are inconsistent.');
    }
    return controllerPreparationObservationSchema.parse({ outcome: 'failed', pod: report });
  }
  if (report.exit_code !== 0 || report.refusal_code || report.message) {
    return controllerPreparationObservationSchema.parse({ outcome: 'failed', pod: report });
  }
  if (
    exported.candidate_sha256 !== canonicalJson(toJsonValue(candidate)).hash ||
    canonicalJson(toJsonValue(exported.owner)).hash !==
      canonicalJson(toJsonValue(preparation.owner)).hash
  ) {
    throw new Error('Portable image differs from its stopped preparation.');
  }
  return controllerPreparationObservationSchema.parse({
    outcome: 'prepared',
    preparation: portablePreparationResultSchema.parse({
      candidate,
      image_export: exported,
      stopped: { ...report, kind: 'pod' },
    }),
  });
};
