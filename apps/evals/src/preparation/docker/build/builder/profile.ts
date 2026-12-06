import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, toJsonValue, sha256, parseJson } from '@malm/contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { evaluationRuntimeFile } from '../../../../runtime-file.ts';
import { preparationSliceName, preparationContainerMemory } from '../../scope.ts';
import { engineJson } from '../../containers/engine.ts';
import {
  containerConfigSchema,
  containerHostSchema,
  OwnedContainerError,
} from '../../containers/containers.schema.ts';
import { containersDirectory, readOperation } from '../../containers/journal.ts';
import { readResourceFile } from '../../resource-files.ts';
import {
  builderInspectionSchema,
  builderProfileSchema,
  builderSpecSchema,
  builderImageSchema,
} from '../builder.schema.ts';
import { readBuilderSpec } from './files.ts';
import { assertOwnedBuilderClientsClosed } from './client.ts';
import { readBuilderSecurityProfile } from '../../../../runtime/container-security.ts';

export const BUILDER_IMAGE =
  'moby/buildkit:v0.34.2-rootless@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1';
const SECCOMP_SHA = 'f03f4a565f0f765a15878ff7c25fdff4c633f09cbee6591d90f4e47ad08b5cbe';
const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');

export const builderSpecification = async (
  preparation: PreparationOptions,
  operation: { operation: string; name: string },
  scratchBytes: number,
) => {
  const securityProfile = await readBuilderSecurityProfile();
  const seccomp = await readFile(
    evaluationRuntimeFile('preparation/docker/build/rootless-seccomp.json'),
    'utf8',
  );
  if (
    sha256(Buffer.from(seccomp)) !== SECCOMP_SHA ||
    !Number.isSafeInteger(scratchBytes) ||
    scratchBytes < 128 * 1024 ** 2
  ) {
    throw held();
  }
  const image = await engineJson(
    'GET',
    `/v1.56/images/${encodeURIComponent(BUILDER_IMAGE)}/json`,
    null,
    builderImageSchema,
  );
  if (
    image.Id !== BUILDER_IMAGE.split('@')[1] ||
    !['arm64', 'amd64'].includes(image.Architecture)
  ) {
    throw held();
  }
  const config = containerConfigSchema.parse({
    Image: image.Id,
    Env: [...image.Config.Env].sort((a, b) => a.localeCompare(b)),
    Entrypoint: ['rootlesskit'],
    Cmd: [
      'setpriv',
      '--no-new-privs',
      'buildkitd',
      `--oci-worker-snapshotter=${securityProfile === 'apparmor-v1' ? 'overlayfs' : 'native'}`,
      '--oci-worker-gc=false',
      '--containerd-worker=false',
    ],
    WorkingDir: '/',
    User: '1000:1000',
    Labels: {
      'com.malm.evaluation-run': preparation.owner.execution_id,
      'com.malm.request-id': preparation.owner.request_id,
      'com.malm.owner-epoch': String(preparation.owner.owner_epoch),
      'com.malm.preparation-operation': operation.operation,
      'com.malm.preparation-owner': canonicalJson(toJsonValue(preparation)).hash,
      'com.malm.preparation-kind': 'rootless-build-disk-v3',
    },
    OpenStdin: false,
    StdinOnce: false,
    Tty: false,
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    StopSignal: 'SIGTERM',
    Healthcheck: { Test: ['NONE'] },
  });
  const memory = preparationContainerMemory(preparation.resources.memory_mib);
  const core = containerHostSchema.parse({
    AutoRemove: false,
    Privileged: false,
    RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    NetworkMode: 'bridge',
    Memory: memory,
    MemorySwap: memory,
    NanoCpus: preparation.resources.cpu_millis * 1000000,
    PidsLimit: preparation.resources.pids,
    CapDrop: ['ALL'],
    CapAdd: ['SETUID', 'SETGID'],
    SecurityOpt: [
      `seccomp=${JSON.stringify(parseJson(seccomp))}`,
      ...(securityProfile === 'apparmor-v1' ? ['apparmor=malm-build-v1'] : []),
    ],
    CgroupParent: preparationSliceName(preparation.owner),
    CgroupnsMode: 'private',
    ReadonlyRootfs: false,
    PidMode: '',
    IpcMode: 'private',
    UTSMode: '',
    UsernsMode: '',
    Binds: [
      `${join(containersDirectory(preparation), operation.operation, 'scratch')}:/home/user/.local/share/buildkit:rw`,
    ],
    PublishAllPorts: false,
    Devices: [],
    DeviceRequests: [],
    LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
  });
  const extra = {
    Tmpfs: {},
    MaskedPaths: [],
    ReadonlyPaths: [],
  };
  return {
    spec: builderSpecSchema.parse({ ...config, HostConfig: { ...core, ...extra } }),
    nativeSpec: toJsonValue({ ...config, HostConfig: core }),
    extra,
    seccompSha: sha256(Buffer.from(seccomp)),
    image,
    securityProfile,
  };
};

export const verifyOwnedBuilderProfile = async (
  preparation: PreparationOptions,
  directory: string,
): Promise<void> => {
  const facts = await readOperation(preparation, directory);
  const profile = await readResourceFile(
    join(directory, 'builder-profile.json'),
    builderProfileSchema,
  );
  const spec = builderSpecSchema.parse(await readBuilderSpec(join(directory, 'builder-spec.json')));
  if (
    profile.value.kind !== facts.intent.value.kind.replaceAll('_', '-') ||
    profile.value.operation_id !== facts.intent.value.operation_id ||
    profile.value.name !== facts.intent.value.name ||
    profile.value.preparation_sha256 !== facts.intent.value.preparation_sha256 ||
    profile.value.resource_sha256 !== facts.intent.value.resource_sha256 ||
    profile.value.native_spec_sha256 !== facts.intent.value.spec_sha256 ||
    profile.value.full_spec_sha256 !== canonicalJson(toJsonValue(spec)).hash ||
    profile.value.image_id !== spec.Image ||
    profile.value.seccomp_sha256 !== SECCOMP_SHA ||
    (profile.value.local_internal_exception
      ? spec.HostConfig.SecurityOpt.some((option) => option.startsWith('apparmor='))
      : !spec.HostConfig.SecurityOpt.includes('apparmor=malm-build-v1')) ||
    canonicalJson(toJsonValue(profile.value.extra)).hash !==
      canonicalJson(
        toJsonValue({
          Tmpfs: spec.HostConfig.Tmpfs,
          MaskedPaths: spec.HostConfig.MaskedPaths,
          ReadonlyPaths: spec.HostConfig.ReadonlyPaths,
        }),
      ).hash
  ) {
    throw held();
  }
  const actual = await engineJson(
    'GET',
    `/v1.56/containers/${encodeURIComponent(facts.created?.value.container_id ?? facts.intent.value.name)}/json`,
    null,
    builderInspectionSchema,
  );
  const observed = {
    ...actual.Config,
    Env: [...actual.Config.Env].sort((a, b) => a.localeCompare(b)),
    HostConfig: actual.HostConfig,
  };
  if (
    canonicalJson(toJsonValue(observed)).hash !== profile.value.full_spec_sha256 ||
    actual.Image !== spec.Image ||
    actual.Name !== `/${profile.value.name}` ||
    (facts.created && actual.Id !== facts.created.value.container_id)
  ) {
    throw held();
  }
  await assertOwnedBuilderClientsClosed(directory);
};
