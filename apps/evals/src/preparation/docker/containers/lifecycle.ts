import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { observePreparationSlice } from '../resources.ts';
import {
  readContainer,
  inspectSpec,
  engineStop,
  engineKill,
  engineRemove,
  assertSupportedEngine,
  containerCgroupPath,
} from './engine.ts';
export { observeContainerProcess } from './engine.ts';
import { readOperation, sealContainerFact, optionalFact } from './journal.ts';
import { processIdentity, processStillRunning } from '../../../runtime/linux-process.ts';
import {
  containerCreatedSchema,
  containerConflictSchema,
  containerIssuedSchema,
  containerRemovedSchema,
  OwnedContainerError,
  containerLastStateSchema,
  containerDeleteIssuedSchema,
  containerDiagnosticSchema,
} from './containers.schema.ts';
import { retainContainerLogs, verifyRetainedContainerLogs } from './logs.ts';
import { verifyOwnedBuilderProfile } from '../build/builder/profile.ts';
import { errorCode } from '@malm/os-compat';

const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');
export const assertContainerCgroupEmpty = async (path: string) => {
  try {
    if (
      !/^populated 0$/mu.test(
        await readFile(join(containerCgroupPath(path), 'cgroup.events'), 'utf8'),
      )
    ) {
      throw held();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
};
export const validateOwnedContainer = async (
  preparation: PreparationOptions,
  directory: string,
) => {
  const facts = await readOperation(preparation, directory);
  const resource = await observePreparationSlice(preparation);
  if (
    facts.intent.value.resource_sha256 !== resource.active_sha256 ||
    facts.intent.value.cgroup !== resource.active.cgroup ||
    facts.intent.value.cgroup_parent !== resource.active.unit
  ) {
    throw held();
  }
  const container = await readContainer(
    facts.created?.value.container_id ?? facts.intent.value.name,
  );
  if (
    container.Name !== `/${facts.intent.value.name}` ||
    container.Image !== facts.intent.value.image_id ||
    (facts.created && container.Id !== facts.created.value.container_id) ||
    canonicalJson(inspectSpec(container)).hash !== facts.intent.value.spec_sha256 ||
    container.Config.Labels['com.malm.preparation-owner'] !==
      facts.intent.value.preparation_sha256 ||
    container.Config.Labels['com.malm.preparation-operation'] !== facts.intent.value.operation_id
  ) {
    throw held();
  }
  const binds = container.HostConfig.Binds.map((bind) => bind.split(':'));
  if (
    container.Mounts.length !== binds.length ||
    container.Mounts.some(
      (mount) =>
        mount.Type !== 'bind' ||
        !binds.some(
          ([source, target, mode]) =>
            mount.Source === source && mount.Destination === target && mount.RW === (mode !== 'ro'),
        ),
    )
  ) {
    throw held();
  }
  if (
    container.Config.Labels['com.malm.preparation-kind'] !==
    facts.intent.value.kind.replaceAll('_', '-')
  ) {
    throw held();
  }
  if (facts.intent.value.kind !== 'probe_v1') {
    await verifyOwnedBuilderProfile(preparation, directory);
  }
  return { facts, container };
};
export const stopOwnedContainerOperation = async (
  preparation: PreparationOptions,
  directory: string,
  logPath?: string,
  requestSettled = false,
) => {
  let facts = await readOperation(preparation, directory);
  const current = await processIdentity();
  if (
    canonicalJson(toJsonValue(current)).hash !==
      canonicalJson(toJsonValue(facts.intent.value.controller)).hash &&
    (await processStillRunning(facts.intent.value.controller))
  ) {
    throw held();
  }
  if (await optionalFact(join(directory, 'conflict.json'), containerConflictSchema)) {
    throw held();
  }
  const issued = await optionalFact(join(directory, 'create-issued.json'), containerIssuedSchema);
  if (!issued || issued.value.intent_sha256 !== facts.intent.sha256) {
    throw held();
  }
  await assertSupportedEngine();
  const resource = await observePreparationSlice(preparation);
  if (resource.active_sha256 !== facts.intent.value.resource_sha256) {
    throw held();
  }
  const deletion = await optionalFact(
    join(directory, 'delete-issued.json'),
    containerDeleteIssuedSchema,
  );
  if (facts.created && (deletion || facts.removed)) {
    let missing = false;
    try {
      await readContainer(facts.created.value.container_id);
    } catch (error) {
      if (!(error instanceof OwnedContainerError) || error.status !== 404) {
        throw error;
      }
      missing = true;
    }
    if (missing) {
      const last = await optionalFact(join(directory, 'last-state.json'), containerLastStateSchema);
      const diagnostic = await optionalFact(
        join(directory, 'diagnostic.json'),
        containerDiagnosticSchema,
      );
      if (
        !deletion ||
        !last ||
        !diagnostic ||
        deletion.value.created_sha256 !== facts.created.sha256 ||
        deletion.value.last_state_sha256 !== last.sha256 ||
        last.value.created_sha256 !== facts.created.sha256 ||
        last.value.container_id !== facts.created.value.container_id ||
        diagnostic.value.container_id !== last.value.container_id ||
        last.value.cgroup !==
          `${facts.intent.value.cgroup}/docker-${facts.created.value.container_id}.scope`
      ) {
        throw held();
      }
      await verifyRetainedContainerLogs(directory, last.value.container_id);
      await assertContainerCgroupEmpty(last.value.cgroup);
      if (facts.removed) {
        return facts.removed.value;
      }
      return (
        await sealContainerFact(join(directory, 'removed.json'), containerRemovedSchema, {
          schema_version: 1,
          created_sha256: facts.created.sha256,
          container_id: last.value.container_id,
          running_sha256: facts.running?.sha256 ?? null,
          start_authorized: Boolean(facts.authorized),
          cgroup_empty: true,
          container_removed: true,
          diagnostic_complete: last.value.diagnostic_complete,
          exit_code: last.value.diagnostic_complete ? last.value.state.ExitCode : null,
          observed_at: new Date().toISOString(),
        })
      ).value;
    }
    if (facts.removed) {
      throw held();
    }
  }
  const checked = await validateOwnedContainer(preparation, directory),
    id = checked.container.Id;
  if (!facts.created) {
    await sealContainerFact(join(directory, 'created.json'), containerCreatedSchema, {
      schema_version: 1,
      intent_sha256: facts.intent.sha256,
      container_id: id,
      spec_sha256: facts.intent.value.spec_sha256,
    });
    facts = await readOperation(preparation, directory);
  }
  if (!facts.created) {
    throw held();
  }
  const group = `${facts.intent.value.cgroup}/docker-${id}.scope`;
  if (
    checked.container.State.Running ||
    checked.container.State.Paused ||
    checked.container.State.Restarting ||
    checked.container.State.Pid !== 0
  ) {
    await engineStop(id).catch(() => {});
    const latest = await validateOwnedContainer(preparation, directory);
    if (latest.container.State.Running || latest.container.State.Pid !== 0) {
      await engineKill(id).catch(() => {});
    }
  }
  const stopped = (await validateOwnedContainer(preparation, directory)).container;
  await retainContainerLogs(preparation, directory, stopped, logPath);
  const last =
    (await optionalFact(join(directory, 'last-state.json'), containerLastStateSchema)) ??
    (await sealContainerFact(join(directory, 'last-state.json'), containerLastStateSchema, {
      schema_version: 1,
      created_sha256: facts.created.sha256,
      container_id: id,
      state: stopped.State,
      cgroup: group,
      diagnostic_complete:
        requestSettled &&
        !stopped.State.Running &&
        stopped.State.Pid === 0 &&
        stopped.State.Status === 'exited',
    }));
  if (
    last.value.created_sha256 !== facts.created.sha256 ||
    last.value.container_id !== id ||
    last.value.cgroup !== group
  ) {
    throw held();
  }
  const beforeDelete =
    (await optionalFact(join(directory, 'delete-issued.json'), containerDeleteIssuedSchema)) ??
    (await sealContainerFact(join(directory, 'delete-issued.json'), containerDeleteIssuedSchema, {
      schema_version: 1,
      created_sha256: facts.created.sha256,
      last_state_sha256: last.sha256,
      requested_at: new Date().toISOString(),
    }));
  if (
    beforeDelete.value.created_sha256 !== facts.created.sha256 ||
    beforeDelete.value.last_state_sha256 !== last.sha256
  ) {
    throw held();
  }
  await validateOwnedContainer(preparation, directory);
  await engineRemove(id).catch((error: Error) => {
    if (!(error instanceof OwnedContainerError) || !error.uncertain) {
      throw error;
    }
  });
  try {
    await readContainer(id);
  } catch (error) {
    if (error instanceof OwnedContainerError && error.status === 404) {
      try {
        await assertContainerCgroupEmpty(group);
      } catch {
        await writeFile(join(containerCgroupPath(group), 'cgroup.kill'), '1');
        await delay(50);
        await assertContainerCgroupEmpty(group);
      }
      return (
        await sealContainerFact(join(directory, 'removed.json'), containerRemovedSchema, {
          schema_version: 1,
          created_sha256: facts.created.sha256,
          container_id: id,
          running_sha256: facts.running?.sha256 ?? null,
          start_authorized: Boolean(facts.authorized),
          cgroup_empty: true,
          container_removed: true,
          diagnostic_complete: last.value.diagnostic_complete,
          exit_code: last.value.diagnostic_complete ? last.value.state.ExitCode : null,
          observed_at: new Date().toISOString(),
        })
      ).value;
    }
    throw error;
  }
  throw held();
};
