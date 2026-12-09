import { beforeEach, expect, test, vi } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { ChildPodError } from '../runtime/child-pod.ts';
import {
  controllerPreparationRequest,
  controllerPreparationResources,
  controllerPreparationStopSchema,
  preparationOptionsFromRequest,
  preparationImageExportSchema,
  preparedEvalCandidateSchema,
} from '@malm/eval-contracts';
import type * as Diagnostics from '../diagnostics.ts';
import type * as ChildPod from '../runtime/child-pod.ts';
import { host } from './main-host.fixture.ts';
import {
  action,
  artifact,
  config,
  diagnostic,
  evalConfig,
  inputSha256,
  namespace,
  podHost,
  pool,
  preparationSha256,
  resetHost,
  scope,
  store,
} from './main.fixture.ts';
import { recordedPreparation } from './main-restart.fixture.ts';
import { runControllerPreparation } from './main.ts';

vi.mock('node:fs/promises', async () => {
  const { host } = await import('./main-host.fixture.ts');
  return { mkdir: host.mkdir, lstat: host.lstat };
});
vi.mock('../actions/ownership.ts', async () =>
  (await import('./main-host.fixture.ts')).ownershipDouble(),
);
vi.mock('../actions/preparation.ts', async () =>
  (await import('./main-host.fixture.ts')).preparationDouble(),
);
vi.mock('../actions/preparation-reuse.ts', async () =>
  (await import('./main-host.fixture.ts')).reuseDouble(),
);
vi.mock('../release.ts', async () => ({
  pinnedControllerRuntime: (await import('./main-host.fixture.ts')).host.pinnedRuntime,
}));
vi.mock('../runtime/child.ts', async () =>
  (await import('./main-host.fixture.ts')).registryDouble(),
);
vi.mock('./builder.ts', async () => (await import('./main-host.fixture.ts')).builderDouble());
vi.mock('../runtime/child-pod.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildPod>()),
  recoverPreparationPod: (await import('./main-host.fixture.ts')).host.recoverPod,
}));
vi.mock('../diagnostics.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Diagnostics>()),
  reportControllerError: (await import('./main-host.fixture.ts')).host.reportError,
}));
vi.mock('../control.ts', async () => ({
  controllerKubectl: (await import('./main-host.fixture.ts')).host.kubectl,
}));
vi.mock('../state.ts', async () => (await import('./main-host.fixture.ts')).stateDouble());
vi.mock('../credentials.ts', async () => ({
  controllerTargetCredentials: (await import('./main-host.fixture.ts')).host.credentials,
}));
vi.mock('./inputs.ts', async () => (await import('./main-host.fixture.ts')).inputsDouble());

beforeEach(resetHost);

const failedHostStopped = {
  schema_version: 1 as const,
  preparation_sha256: 'f'.repeat(64),
  drained_sha256: '0'.repeat(64),
  stopped_sha256: '1'.repeat(64),
  operations: 0,
};

const terminal = async (launched: { code: number | null; stdout: string; stderr: string }) => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.runChild.mockResolvedValue(launched);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });
  return controllerPreparationStopSchema.parse(host.fail.mock.calls[0]?.[2]?.stopped);
};

test('empty stdout still closes the deleted pod with a terminal failure', async () => {
  const proof = await terminal({ code: 0, stdout: '', stderr: '' });
  expect(proof).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_RESULT_MISSING',
      message: 'Pod preparation coordinator exited 0 without a valid result.',
    },
  });
  expect(diagnostic()).toStrictEqual({
    name: 'ControllerOperationError',
    code: 'PREPARATION_POD_RESULT_MISSING',
    message: 'Pod preparation coordinator exited 0 without a valid result.; exit=0',
    cause: undefined,
  });
});

test('a non-zero coordinator exit records the exit code and closes the pod', async () => {
  const proof = await terminal({ code: 1, stdout: '', stderr: 'container runner refused' });
  expect(proof).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 1,
      refusal_code: 'PREPARATION_POD_RESULT_MISSING',
      message:
        'Pod preparation coordinator exited 1 without a valid result. container runner refused',
    },
  });
});

test('a thrown pod preparation keeps its exec exit and stderr in one diagnostic', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  // The builder's own process failure: exit and stripped stderr in the
  // message, the status on the error, and never the raw exec error as a cause.
  const exec = Object.assign(
    new Error('The owned preparation builder command failed. (exit 1): builder failed at its tail'),
    { code: 1 },
  );
  host.runChild.mockRejectedValueOnce(exec);

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: null,
      refusal_code: 'PREPARATION_POD_FAILED',
      message: `Pod-mode preparation did not complete: ${exec.message}`,
    },
  });
  expect(diagnostic()).toStrictEqual({
    name: 'ControllerOperationError',
    code: 'PREPARATION_POD_FAILED',
    message: `Pod-mode preparation did not complete: ${exec.message}; exit=1; cause=Error[1]: ${exec.message}`,
    cause: undefined,
  });
});

test('an unexpected coordinator outcome is terminal, not a thrown uncertainty', async () => {
  const proof = await terminal({
    code: 0,
    stdout: JSON.stringify({ outcome: 'failed', stopped: failedHostStopped }) + '\n',
    stderr: '',
  });
  expect(proof).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 0,
      refusal_code: 'PREPARATION_POD_OUTCOME_UNEXPECTED',
      message: 'Pod preparation returned an unexpected failed result (exit 0).',
    },
  });
});

test('a prepared pod image is published and committed against its pod stop proof', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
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
  const published = {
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
  host.runChild
    .mockResolvedValueOnce({
      code: 0,
      stdout:
        JSON.stringify({
          outcome: 'prepared',
          preparation: { candidate, image_export: exported, stopped },
        }) + '\n',
      stderr: '',
    })
    .mockResolvedValueOnce({ code: 0, stdout: JSON.stringify(published) + '\n', stderr: '' });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.recoverPod).toHaveBeenCalledTimes(2);
  expect(host.fail).not.toHaveBeenCalled();
  expect(host.commit).toHaveBeenCalledTimes(1);
  const committed = host.commit.mock.calls[0]?.[2];
  expect.assert(committed);
  expect(committed.image).toMatchObject({
    protocol: 'controller_prepared_image_v1',
    artifact_sha256: artifact,
    preparation: { candidate, image_export: exported, stopped },
    registry: published,
  });
  expect(committed.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: stopped,
  });
  expect(committed.expected).toStrictEqual({
    preparation_pod_namespace: namespace,
    preparation_pod_mode: true,
    preparation_exit_code: 0,
  });
  // A restart can resume only if the coordinator result is recorded before publish.
  const observedSave = host.saveFact.mock.calls.findIndex(([path]) =>
    String(path).endsWith('observed.json'),
  );
  expect(host.saveFact.mock.calls[observedSave]?.[1]).toStrictEqual({
    outcome: 'prepared',
    preparation: { candidate, image_export: exported, stopped },
  });
  expect(host.saveFact.mock.invocationCallOrder[observedSave]).toBeLessThan(
    host.runChild.mock.invocationCallOrder[1] ?? 0,
  );
});

test('a rejected archive validation never writes the publish marker, publishes or commits', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  const recorded = recordedPreparation();
  host.runChild.mockResolvedValueOnce({
    code: 0,
    stdout: JSON.stringify({ outcome: 'prepared', preparation: recorded.preparation }) + '\n',
    stderr: '',
  });
  host.validateArchive.mockRejectedValueOnce(new Error('Fixture archive invalid.'));

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  // Only the coordinator ran: validation refused before any registry work.
  expect(host.runChild).toHaveBeenCalledTimes(1);
  expect(host.runChild.mock.calls[0]?.[1]).toMatchObject({ invocation: { operation: 'prepare' } });
  // The publish grant/marker is never written and the registry is never asked to
  // publish; the action fails with the validation refusal instead of committing.
  expect(host.saveFact).not.toHaveBeenCalledWith(
    expect.stringMatching(/publish-requested\.json$/u),
    expect.anything(),
  );
  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toMatchObject({
    preparation: { refusal_code: 'PREPARATION_POD_FAILED' },
  });
});

test('a coded builder refusal reaches the user with its code and reason, an uncoded one stays generic', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
  host.runChild.mockRejectedValueOnce(
    new ChildPodError('PREPARATION_INTERFACE_UNSUPPORTED', 'Plugin evals cannot run here yet.'),
  );

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.fail.mock.calls[0]?.[2]?.cause).toStrictEqual({
    code: 'PREPARATION_INTERFACE_UNSUPPORTED',
    message: 'Plugin evals cannot run here yet.',
    next: 'Switch the eval to a CLI interface (published package or uploaded Linux executable), a stdio MCP server from a published package, a plugin from an npm package, or a remote HTTP MCP server, then run eval setup again.',
  });

  host.fail.mockClear();
  host.runChild.mockRejectedValueOnce(
    new ChildPodError('CONTROLLER_REGISTRY_ENDPOINT', 'operator-only /var/lib/x'),
  );

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.fail.mock.calls[0]?.[2]?.cause).toMatchObject({
    code: 'PREPARATION_POD_FAILED',
    message: 'Preparation failed before any trial could start.',
  });
});

test('a non-zero coordinator exit is failed even when it reports a prepared image', async () => {
  host.credentials.mockResolvedValue({ environment: {}, policy: [] });
  host.requestPreparation.mockResolvedValue(true);
  host.recoverPod.mockResolvedValue({ created: true, host: podHost });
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
    exit_code: 1,
    kind: 'pod' as const,
  };
  host.runChild.mockResolvedValueOnce({
    code: 1,
    stdout:
      JSON.stringify({
        outcome: 'prepared',
        preparation: { candidate, image_export: exported, stopped },
      }) + '\n',
    stderr: '',
  });

  await runControllerPreparation({
    config,
    pool,
    store,
    action,
    signal: new AbortController().signal,
  });

  expect(host.commit).not.toHaveBeenCalled();
  expect(host.fail).toHaveBeenCalledTimes(1);
  expect(host.fail.mock.calls[0]?.[2]?.stopped).toStrictEqual({
    protocol: 'controller_preparation_stop_v1',
    scope,
    host: podHost,
    preparation: {
      schema_version: 1,
      preparation_sha256: preparationSha256,
      exit_code: 1,
      refusal_code: 'PREPARATION_POD_EXIT_MISMATCH',
      message: 'Pod preparation reported prepared with exit 1.',
    },
  });
});
