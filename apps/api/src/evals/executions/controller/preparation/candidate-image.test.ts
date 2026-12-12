import { expect, test, vi } from 'vitest';
import { ChildPodError } from '../runtime/child-pod.ts';
import { runBuilderPreparation } from './builder.ts';
import {
  providerImageBuildUnavailable,
  runCandidatePreparation,
  unrecordedProviderImage,
} from './candidate-image.ts';
import { config, evalConfig, scope } from './main.fixture.ts';
import { userRefusals } from './refusals.ts';

vi.mock('./builder.ts', () => ({
  registryCredentials: () => ({}),
  runBuilderPreparation: vi.fn(),
  readBuilderExport: vi.fn(),
  validateBuilderArchive: vi.fn(),
}));

const build = {
  unit: 'malm-preparation-00000000000000000000000000000000',
  directory: '/var/lib/malm-controller/preparations/00000000000000000000000000000000',
  scope: {
    org_id: scope.org_id,
    evaluation_id: scope.evaluation_id,
    execution_id: scope.execution_id,
  },
  options: {
    directory: `/var/lib/malm/work/orgs/${scope.org_id}/evaluations/${scope.evaluation_id}/executions/${scope.execution_id}/supervisor/preparations/1-${scope.request_id}`,
    resources: {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 1024,
      disk_mib: 4096,
      pids: 128,
      timeout_seconds: 600,
    },
    owner: {
      org_id: scope.org_id,
      evaluation_id: scope.evaluation_id,
      execution_id: scope.execution_id,
      request_id: scope.request_id,
      owner_epoch: 1,
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
    },
  },
  evalConfig,
  inputManifest: { key: 'inputs/inputs.tar.gz', sha256: 'c'.repeat(64), bytes: 1024, revision: 1 },
};

const refusal = async (work: Promise<unknown>) => {
  const error: unknown = await work.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ChildPodError)) {
    throw new Error('expected a ChildPodError', { cause: error });
  }
  return { code: error.code, message: error.message };
};

test('the kubernetes sandbox builds in-cluster with the unchanged builder inputs', async () => {
  const launched = { code: 0, stdout: '{"outcome":"prepared"}', stderr: '' };
  vi.mocked(runBuilderPreparation).mockResolvedValue(launched);

  const result = await runCandidatePreparation(
    config,
    { ...build, sandbox: { kind: 'kubernetes' } },
    AbortSignal.timeout(1000),
  );

  expect(result).toStrictEqual(launched);
  expect(runBuilderPreparation).toHaveBeenCalledWith(config, build, expect.any(AbortSignal));
});

test('a provider sandbox refuses instead of building in the cluster', async () => {
  vi.mocked(runBuilderPreparation).mockClear();

  const refused = await refusal(
    runCandidatePreparation(
      config,
      { ...build, sandbox: { kind: 'example-sandbox' } },
      AbortSignal.timeout(1000),
    ),
  );

  expect(refused.code).toBe('PREPARATION_SANDBOX_PROVIDER_UNAVAILABLE');
  expect(refused.message).toContain('keep the organization on the kubernetes sandbox');
  expect(runBuilderPreparation).not.toHaveBeenCalled();
});

test('a provider build that succeeds is refused until Malm can record its image', async () => {
  const image = {
    protocol: 'provider_prepared_image_v1' as const,
    provider: 'example-sandbox',
    image: 'example-image',
    image_id: 'example-image-id',
    dockerfile_sha256: 'd'.repeat(64),
    dockerfile_bytes: 2048,
    context_sha256: 'e'.repeat(64),
    platform: 'linux/arm64' as const,
  };

  expect(
    await refusal(
      runCandidatePreparation(
        config,
        {
          ...build,
          sandbox: { kind: 'example-sandbox' },
          providerImageBuild: () => Promise.resolve(image),
        },
        AbortSignal.timeout(1000),
      ),
    ),
  ).toStrictEqual({
    code: 'PREPARATION_PROVIDER_IMAGE_UNRECORDED',
    message:
      'The example-sandbox provider built example-image, but Malm cannot record a provider image yet.',
  });
});

test('a sandbox kind the contract does not allow is refused before any build', async () => {
  await expect(
    runCandidatePreparation(
      config,
      { ...build, sandbox: { kind: 'Not a kind' } },
      AbortSignal.timeout(1000),
    ),
  ).rejects.toThrow();
});

test('a provider image has no record shape Malm can keep yet', () => {
  const error = unrecordedProviderImage({
    protocol: 'provider_prepared_image_v1',
    provider: 'example-sandbox',
    image: 'example-image',
    image_id: 'example-image-id',
    dockerfile_sha256: 'd'.repeat(64),
    dockerfile_bytes: 2048,
    context_sha256: 'e'.repeat(64),
    platform: 'linux/arm64',
  });

  expect(error.code).toBe('PREPARATION_PROVIDER_IMAGE_UNRECORDED');
  expect(error.message).toContain('example-sandbox provider built example-image');
});

test('the provider refusal names the next step users can take', () => {
  expect(userRefusals['PREPARATION_SANDBOX_PROVIDER_UNAVAILABLE']).toContain('kubernetes sandbox');
});

test('the unavailable provider build rejects with its own stable code', async () => {
  expect(
    await refusal(
      providerImageBuildUnavailable({
        provider: 'example-sandbox',
        build,
        signal: AbortSignal.timeout(1000),
      }),
    ),
  ).toStrictEqual({
    code: 'PREPARATION_SANDBOX_PROVIDER_UNAVAILABLE',
    message:
      'Provider image builds are not available yet: keep the organization on the kubernetes sandbox.',
  });
});
