import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { canonicalJson, objectChunkSchema, parseJson, toJsonValue } from '@malm/contracts';
import {
  preparationImageExportSchema,
  portablePreparationResultSchema,
  type PreparationOptions,
  type preparationBuilderRequestSchema,
  type preparationBuilderResultSchema,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { preparationBuilderJournal, verifyPreparationBuilder } from '../runtime/child-pod.ts';
import { preparationBuilderSchema } from '../runtime/child.schema.ts';
import { runControllerRegistry } from '../runtime/child.ts';
import { optionalControllerFact, saveControllerFact } from '../state.ts';
import { builderOutputDirectory } from './builder-commands.ts';
import { transferBuilderOutputs } from './builder-transfer.ts';
import { privatePreparationDirectory } from './inputs.ts';
import {
  archiveReceiptSchema,
  baseExportSchema,
  builderTransferInventorySchema,
  validatedImageSchema,
} from './preparation.schema.ts';

type Preparation = z.infer<typeof portablePreparationResultSchema>;
type ProbeEvidence = z.infer<typeof builderTransferInventorySchema>['evidence'][number];

export const registryCredentials = (config: ExecutionControllerConfig) => ({
  endpoint: config.CONTROLLER_REGISTRY_ENDPOINT,
  ca_file: config.CONTROLLER_REGISTRY_CA_FILE,
  cert_file: config.CONTROLLER_REGISTRY_CERT_FILE,
  key_file: config.CONTROLLER_REGISTRY_KEY_FILE,
});

export const readRegistryOutput = async (
  config: ExecutionControllerConfig,
  invocation: object,
  signal: AbortSignal,
) => {
  const result = await runControllerRegistry(config, invocation, signal);
  if (result.code !== 0) {
    throw new Error('Controller could not verify the preparation OCI artifact.');
  }
  return parseJson(result.stdout);
};

export const readBuilderExport = (directory: string) =>
  optionalControllerFact(join(directory, 'builder-export.json'), archiveReceiptSchema);

/** The export receipt, once it names this coordinator, the journaled builder and this preparation. */
const requireCapturedReceipt = async (
  config: ExecutionControllerConfig,
  archive: { unit: string; directory: string; coordinatorUid: string; preparation: Preparation },
) => {
  const receipt = await readBuilderExport(archive.directory);
  const builder = await optionalControllerFact(
    join(preparationBuilderJournal(config, archive.unit), 'builder.json'),
    preparationBuilderSchema,
  );
  if (
    receipt?.coordinator_uid !== archive.coordinatorUid ||
    !builder ||
    builder.uid !== receipt.builder_uid ||
    canonicalJson(toJsonValue(receipt.preparation)).hash !==
      canonicalJson(toJsonValue(archive.preparation)).hash
  ) {
    throw new Error(
      'Preparation archive receipt differs from the controller-captured builder output.',
    );
  }
  return receipt;
};

/** Stream one probe file, refusing it once it exceeds its recorded byte count. */
const digestProbe = async (
  file: Awaited<ReturnType<typeof open>>,
  evidence: ProbeEvidence,
  signal: AbortSignal,
) => {
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
    const body = objectChunkSchema.parse(chunk);
    bytes += body.byteLength;
    if (bytes > evidence.bytes) {
      throw new Error('Preparation probe evidence exceeded its recorded byte count.');
    }
    digest.update(body);
  }
  return { bytes, sha256: digest.digest('hex') };
};

/** Probe evidence is a root-owned, single-link 0400 regular file of its recorded size. */
const probeIsSealed = (info: Stats, evidence: ProbeEvidence) =>
  info.isFile() &&
  info.uid === 0 &&
  info.nlink === 1 &&
  (info.mode & 0o777) === 0o400 &&
  info.size === evidence.bytes;

const verifyProbeEvidence = async (path: string, evidence: ProbeEvidence, signal: AbortSignal) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!probeIsSealed(before, evidence)) {
      throw new Error('Preparation probe evidence no longer matches its sealed receipt.');
    }
    const read = await digestProbe(file, evidence, signal);
    const after = await file.stat();
    if (
      read.bytes !== evidence.bytes ||
      read.sha256 !== evidence.sha256 ||
      after.ctimeMs !== before.ctimeMs ||
      after.mtimeMs !== before.mtimeMs
    ) {
      throw new Error('Preparation probe evidence differs from its sealed receipt.');
    }
  } finally {
    await file.close();
  }
};

export const validateBuilderArchive = async (
  config: ExecutionControllerConfig,
  archive: { unit: string; directory: string; coordinatorUid: string; preparation: Preparation },
  signal: AbortSignal,
) => {
  const { preparation } = archive;
  const receipt = await requireCapturedReceipt(config, archive);
  const validated = validatedImageSchema.parse(
    await readRegistryOutput(
      config,
      {
        operation: 'validate_candidate',
        image_export: preparation.image_export,
        working_directory: preparation.candidate.runtime.working_directory,
      },
      signal,
    ),
  );
  if (validated.config_digest !== preparation.image_export.image_id) {
    throw new Error('Preparation image config differs from the owned builder output.');
  }
  for (const evidence of receipt.inventory.evidence) {
    await verifyProbeEvidence(
      join(dirname(preparation.image_export.archive), 'probes', basename(evidence.path)),
      evidence,
      signal,
    );
  }
};

/** Export the pinned runtime base to the controller-staged archive through the registry. */
export const exportRuntimeBase = async (
  config: ExecutionControllerConfig,
  exported: {
    base: { image_id: string; unpacked_bytes: number };
    platform: string;
    archive: string;
  },
  signal: AbortSignal,
) =>
  baseExportSchema.parse(
    await readRegistryOutput(
      config,
      {
        operation: 'export_runtime_base',
        digest: exported.base.image_id,
        platform: exported.platform,
        archive: exported.archive,
        limit_bytes: exported.base.unpacked_bytes + 2 * 1024 ** 2,
        ...registryCredentials(config),
      },
      signal,
    ),
  );

/** Copy the verified builder outputs to the controller and record the export receipt. */
export const captureBuilderOutput = async (
  config: ExecutionControllerConfig,
  captured: {
    unit: string;
    directory: string;
    options: PreparationOptions;
    platform: string;
    coordinator: { uid: string };
    builder: Awaited<ReturnType<typeof verifyPreparationBuilder>>;
    request: z.infer<typeof preparationBuilderRequestSchema>;
    output: z.infer<typeof preparationBuilderResultSchema>;
  },
  signal: AbortSignal,
) => {
  const { unit, options, builder, output } = captured;
  const inventory = builderTransferInventorySchema.parse({
    archive: output.archive,
    evidence: output.probes,
  });
  const exports = join(options.directory, '.oci-exports');
  await privatePreparationDirectory(exports);
  const destination = join(exports, 'image-builder');
  await verifyPreparationBuilder(config, unit);
  await transferBuilderOutputs(
    config,
    { ...builder, directory: builderOutputDirectory },
    inventory,
    destination,
    captured.request.disk_bytes,
    signal,
  );
  await verifyPreparationBuilder(config, unit);
  const imageExport = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: options.owner,
    candidate_sha256: canonicalJson(toJsonValue(output.candidate)).hash,
    archive: join(destination, 'image.tar'),
    archive_sha256: output.archive.sha256,
    archive_bytes: output.archive.bytes,
    digest: output.digest,
    image_id: output.config_digest,
    platform: captured.platform,
  });
  const preparation = portablePreparationResultSchema.parse({
    candidate: output.candidate,
    image_export: imageExport,
    stopped: {
      kind: 'pod',
      schema_version: 1,
      preparation_sha256: canonicalJson(toJsonValue(options)).hash,
      exit_code: 0,
    },
  });
  await saveControllerFact(
    join(captured.directory, 'builder-export.json'),
    archiveReceiptSchema.parse({
      coordinator_uid: captured.coordinator.uid,
      builder_uid: builder.uid,
      preparation,
      inventory,
    }),
  );
  return preparation;
};
