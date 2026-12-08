import { basename } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerPreparationObservationSchema,
  controllerPreparationRequest,
  controllerPreparationResources,
  preparationImageExportSchema,
  preparationOptionsFromRequest,
  preparedEvalCandidateSchema,
} from '@malm/eval-contracts';
import { host } from './main-host.fixture.ts';
import {
  action,
  artifact,
  config,
  evalConfig,
  inputSha256,
  podHost,
  pool,
  preparationSha256,
  scope,
  store,
  work,
} from './main.fixture.ts';
import { runControllerPreparation } from './main.ts';

/**
 * The durable facts a restart finds: the launch marker, the controller's exit
 * observation and the coordinator result it captured before publishing. The
 * pod's own files are never inputs.
 */
export const recordedPreparation = () => {
  const candidate = preparedEvalCandidateSchema.parse({
    kind: 'mcp-http',
    name: 'inventory',
    url: 'https://example.invalid/mcp',
    identity: { name: 'inventory' },
    inspection: { kind: 'mcp', tools: [] },
    runtime: {
      kind: 'docker',
      image: 'saved-image',
      image_id: `sha256:${'c'.repeat(64)}`,
      platform: 'linux/arm64',
      agent_installations: ['codex'],
      working_directory: '/workspace',
    },
  });
  const options = preparationOptionsFromRequest(
    controllerPreparationRequest(scope, evalConfig, inputSha256, controllerPreparationResources),
  );
  const digest = `sha256:${'e'.repeat(64)}`;
  const exported = preparationImageExportSchema.parse({
    protocol: 'preparation_image_export_v1',
    owner: options.owner,
    candidate_sha256: canonicalJson(toJsonValue(candidate)).hash,
    archive: `${options.directory}/.oci-exports/image.tar`,
    archive_sha256: 'f'.repeat(64),
    archive_bytes: 1024,
    digest,
    image_id: candidate.runtime.image_id,
    platform: 'linux/arm64',
  });
  const stopped = {
    schema_version: 1 as const,
    preparation_sha256: preparationSha256,
    exit_code: 0,
    kind: 'pod' as const,
  };
  const preparation = { candidate, image_export: exported, stopped };
  const registry = {
    protocol: 'prepared_registry_image_v1' as const,
    image: `registry.example/malm/prepared/${scope.org_id}/${scope.evaluation_id}@${digest}`,
    digest,
    config_digest: candidate.runtime.image_id,
    platform: 'linux/arm64' as const,
    image_id: candidate.runtime.image_id,
    archive_sha256: exported.archive_sha256,
    verified_bytes: 1024,
    verified_files: 2,
  };
  const saved = {
    protocol: 'controller_prepared_image_v1' as const,
    artifact_sha256: artifact,
    preparation,
    registry,
  };
  return { candidate, exported, stopped, preparation, registry, saved };
};

type RestartInput = {
  exit?: { code: number | null } | null;
  observed?: unknown;
  publishRequested?: boolean;
  transferred?: boolean;
  recovered?: { created: boolean; host: object };
  /** The execution is cancelled after the controller's initial read of its action. */
  cancelledAfterRead?: () => boolean;
};

/** The builder export a restart finds: only a prepared result the controller recorded or transferred. */
const transferredExport = (input: RestartInput) => {
  const observed = controllerPreparationObservationSchema.safeParse(input.observed);
  return observed.success &&
    observed.data.outcome === 'prepared' &&
    (input.exit || input.transferred)
    ? { preparation: observed.data.preparation }
    : null;
};

/** The durable facts a restart reads, by file name. */
const restartFacts = (input: RestartInput): Record<string, () => unknown> => ({
  'launch-requested.json': () => ({ scope, artifact_sha256: artifact }),
  'prepare-exit.json': () => input.exit ?? null,
  'builder-export.json': () => transferredExport(input),
  'observed.json': () => input.observed ?? null,
  'publish-requested.json': () =>
    input.publishRequested
      ? { scope, artifact_sha256: artifact, archive_sha256: 'f'.repeat(64) }
      : null,
});

export const restart = async (input: RestartInput) => {
  const initial = {
    ...work(),
    controller_action: { ...action, state: 'requested', request_sha256: 'e'.repeat(64) },
    organization_live: true,
  };
  host.readWork.mockResolvedValueOnce(initial).mockImplementation(() =>
    Promise.resolve({
      ...initial,
      cancelled: input.cancelledAfterRead?.() ?? false,
    }),
  );
  const facts = restartFacts(input);
  host.optionalFact.mockImplementation((path: string) =>
    Promise.resolve(facts[basename(path)]?.() ?? null),
  );
  host.recoverPod.mockResolvedValue(input.recovered ?? { created: true, host: podHost });
  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });
};

export const recoveredRefusal = (input: {
  exit_code: number | null;
  refusal_code?: string;
  message: string;
}) => ({
  protocol: 'controller_preparation_stop_v1',
  scope,
  host: podHost,
  preparation: {
    schema_version: 1,
    preparation_sha256: preparationSha256,
    exit_code: input.exit_code,
    ...(input.refusal_code ? { refusal_code: input.refusal_code } : {}),
    message: input.message,
  },
});

/** Emulates saveControllerFact's immutable fact: an identical re-save is a no-op. */
export const immutableFacts = (recorded: Record<string, unknown>) => {
  const facts = new Map(Object.entries(recorded));
  host.saveFact.mockImplementation((path: string, value: object) => {
    const existing = facts.get(basename(path));
    if (
      existing !== undefined &&
      canonicalJson(toJsonValue(existing)).hash !== canonicalJson(toJsonValue(value)).hash
    ) {
      return Promise.reject(
        new Error('Controller fact conflicts with its original durable value.'),
      );
    }
    facts.set(basename(path), value);
    return Promise.resolve();
  });
  return facts;
};
