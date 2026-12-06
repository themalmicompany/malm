import { createBuilderScratch, verifyBuilderScratch } from '../scratch/create.ts';
import { join } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { PreparationOptions } from '../../../prepare.schema.ts';
import { observePreparationSlice } from '../../resources.ts';
import {
  engineCreate,
  engineJson,
  readContainer,
  assertSupportedEngine,
} from '../../containers/engine.ts';
import { validateOwnedContainer, observeContainerProcess } from '../../containers/lifecycle.ts';
import { sealContainerFact, unfenced } from '../../containers/journal.ts';
import { processIdentity } from '../../../../runtime/linux-process.ts';
import {
  containerIntentSchema,
  containerIssuedSchema,
  containerCreatedSchema,
  containerAuthorizedSchema,
  containerRunningSchema,
  containerEmptyReplySchema,
  containerConflictSchema,
  OwnedContainerError,
} from '../../containers/containers.schema.ts';
import { builderProfileSchema } from '../builder.schema.ts';
import { builderSpecification } from './profile.ts';
import { sealBuilderSpec } from './files.ts';
import type { rewriteOwnedBuildRecipe } from '../builder-command.ts';

export const createOwnedBuilder = async (
  preparation: PreparationOptions,
  operation: { directory: string; operation: string; name: string },
  args: readonly string[],
  build: Awaited<ReturnType<typeof rewriteOwnedBuildRecipe>>,
  scratchBytes: number,
  signal?: AbortSignal,
) => {
  const resource = await observePreparationSlice(preparation);
  const specification = await builderSpecification(preparation, operation, scratchBytes);
  await assertSupportedEngine();
  const specSha = await sealBuilderSpec(
    join(operation.directory, 'builder-spec.json'),
    toJsonValue(specification.spec),
  );
  const intent = await sealContainerFact(
    join(operation.directory, 'intent.json'),
    containerIntentSchema,
    {
      schema_version: 1,
      kind: 'rootless_build_disk_v3',
      protocol: 'owned_container_remove_v1',
      engine_version: '29.9.2',
      engine_commit: '0367cbe',
      engine_api: '1.56',
      operation_id: operation.operation,
      name: operation.name,
      preparation_sha256: canonicalJson(toJsonValue(preparation)).hash,
      args_sha256: canonicalJson(toJsonValue(args)).hash,
      environment_sha256: canonicalJson(toJsonValue(specification.image.Config.Env)).hash,
      spec_sha256: canonicalJson(specification.nativeSpec).hash,
      image_id: specification.image.Id,
      controller: await processIdentity(),
      resource_sha256: resource.active_sha256,
      cgroup_parent: resource.active.unit,
      cgroup: resource.active.cgroup,
      created_at: new Date().toISOString(),
    },
  );
  const profile = await sealContainerFact(
    join(operation.directory, 'builder-profile.json'),
    builderProfileSchema,
    {
      schema_version: 1,
      kind: 'rootless-build-disk-v3',
      operation_id: operation.operation,
      preparation_sha256: intent.value.preparation_sha256,
      resource_sha256: resource.active_sha256,
      name: operation.name,
      image_id: specification.image.Id,
      native_spec_sha256: intent.value.spec_sha256,
      full_spec_sha256: specSha,
      seccomp_sha256: specification.seccompSha,
      recipe_sha256: canonicalJson(toJsonValue(build.recipe)).hash,
      contexts: build.contexts,
      extra: specification.extra,
      local_internal_exception: specification.securityProfile === 'internal-local-v1',
    },
  );
  signal?.throwIfAborted();
  await unfenced(preparation);
  try {
    await readContainer(operation.name);
    await sealContainerFact(join(operation.directory, 'conflict.json'), containerConflictSchema, {
      schema_version: 1,
      intent_sha256: intent.sha256,
      reason: 'NAME_CONFLICT',
    });
    throw new OwnedContainerError('OWNED_CONTAINER_HELD');
  } catch (error) {
    if (!(error instanceof OwnedContainerError) || error.status !== 404) {
      throw error;
    }
  }
  await createBuilderScratch(preparation, operation.directory, scratchBytes, signal);
  await verifyBuilderScratch(preparation, operation.directory);
  await sealContainerFact(join(operation.directory, 'create-issued.json'), containerIssuedSchema, {
    schema_version: 1,
    intent_sha256: intent.sha256,
    requested_at: new Date().toISOString(),
  });
  signal?.throwIfAborted();
  await unfenced(preparation);
  const created = await engineCreate(operation.name, toJsonValue(specification.spec));
  const checked = await validateOwnedContainer(preparation, operation.directory);
  if (checked.container.Id !== created.Id || checked.container.State.Status !== 'created') {
    throw new OwnedContainerError('OWNED_CONTAINER_HELD');
  }
  const identity = await sealContainerFact(
    join(operation.directory, 'created.json'),
    containerCreatedSchema,
    {
      schema_version: 1,
      intent_sha256: intent.sha256,
      container_id: created.Id,
      spec_sha256: intent.value.spec_sha256,
    },
  );
  await sealContainerFact(join(operation.directory, 'authorized.json'), containerAuthorizedSchema, {
    schema_version: 1,
    created_sha256: identity.sha256,
    authority: 'may_have_started',
    authorized_at: new Date().toISOString(),
  });
  signal?.throwIfAborted();
  await unfenced(preparation);
  await engineJson(
    'POST',
    `/v1.56/containers/${created.Id}/start`,
    null,
    containerEmptyReplySchema,
    204,
  );
  const running = await observeContainerProcess(preparation, await readContainer(created.Id));
  await sealContainerFact(join(operation.directory, 'running.json'), containerRunningSchema, {
    schema_version: 1,
    created_sha256: identity.sha256,
    ...running,
  });
  return { profile, containerId: created.Id };
};
