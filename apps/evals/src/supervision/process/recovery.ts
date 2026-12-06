import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import { scopedRecoveryStopIntentSchema, scopedRecoveryStoppedSchema } from '@malm/eval-contracts';
import { anchored } from '../capture/files.ts';
import { processIdentity, processStillRunning } from '../../runtime/linux-process.ts';
import { optionalControllerFile, sealControllerFile } from '../controller/files.ts';
import { readScopedLaunch } from './launch.ts';
import { stopScope, signalIdentity } from './scope.ts';
import { recoveryCgroupSchema } from './recovery.schema.ts';
import { readRecoveryScope, assertScopeGeneration } from './scope-identity.ts';
import { errorCode } from '@malm/os-compat';
const held = () => new Error('Scoped launch stop is uncertain; preserve its ownership.');
const emptyCgroup = async (path: string, inode?: string) => {
  try {
    const before = await stat(`/sys/fs/cgroup${path}`, { bigint: true });
    if (inode && before.ino.toString() !== inode) {
      throw held();
    }
    const events = await readFile(`/sys/fs/cgroup${path}/cgroup.events`, 'utf8');
    const after = await stat(`/sys/fs/cgroup${path}`, { bigint: true });
    if (before.ino !== after.ino || !/^populated 0$/mu.test(events)) {
      throw held();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return;
    }
    throw error;
  }
};
const inactive = async (unit: string, cgroup: string, activeTime?: string, inode?: string) => {
  const state = await readRecoveryScope(unit);
  if (
    !['inactive', 'failed'].includes(state.ActiveState) ||
    (state.ControlGroup && state.ControlGroup !== cgroup) ||
    (activeTime && !['0', activeTime].includes(state.ActiveEnterTimestampMonotonic))
  ) {
    throw held();
  }
  await emptyCgroup(cgroup, inode);
};

export const recoverScopedLaunchStop = async (
  directory: string,
  known: Awaited<ReturnType<typeof readScopedLaunch>>,
  expectedCgroup: string,
  gracefulJournal?: string,
) => {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) {
    throw held();
  }
  recoveryCgroupSchema.parse(expectedCgroup);
  const root = await anchored(directory);
  try {
    const info = await root.stat();
    if (info.uid !== 0 || info.mode & 0o077) {
      throw held();
    }
  } finally {
    await root.close();
  }
  const facts = await readScopedLaunch(directory);
  const same = () => canonicalJson(toJsonValue(facts)).hash;
  if (
    same() !== canonicalJson(toJsonValue(known)).hash ||
    !facts.launcher ||
    !facts.scope ||
    facts.scope.value.cgroup !== expectedCgroup ||
    !expectedCgroup.endsWith(`/${facts.intent.value.unit}`) ||
    (facts.intent.value.parent_slice &&
      expectedCgroup !== `/${facts.intent.value.parent_slice}/${facts.intent.value.unit}`)
  ) {
    throw held();
  }
  for (const fact of [
    facts.intent,
    facts.launcher,
    facts.scope,
    ...(facts.authorized ? [facts.authorized] : []),
    ...(facts.outcome ? [facts.outcome] : []),
  ]) {
    if (canonicalJson(toJsonValue(fact.value)).hash !== fact.sha256) {
      throw held();
    }
  }
  const identity = await processIdentity(),
    launcher = facts.launcher.value.identity;
  if (
    identity.boot_id !== facts.intent.value.controller.boot_id ||
    launcher.boot_id !== identity.boot_id ||
    ((await processStillRunning(facts.intent.value.controller)) &&
      canonicalJson(toJsonValue(identity)).hash !==
        canonicalJson(toJsonValue(facts.intent.value.controller)).hash)
  ) {
    throw held();
  }
  const unchanged = async () => {
    if (same() !== canonicalJson(toJsonValue(await readScopedLaunch(directory))).hash) {
      throw held();
    }
  };
  let intent = await optionalControllerFile(
    join(directory, 'recovery-stop-intent.json'),
    scopedRecoveryStopIntentSchema,
  );
  const stopped = await optionalControllerFile(
    join(directory, 'recovery-stopped.json'),
    scopedRecoveryStoppedSchema,
  );
  if (stopped && !intent) {
    throw held();
  }
  if (
    !intent &&
    !stopped &&
    facts.outcome?.value.launcher_closed &&
    facts.outcome.value.scope_observed &&
    facts.outcome.value.scope_stopped
  ) {
    if (await processStillRunning(launcher)) {
      throw held();
    }
    await assertScopeGeneration(facts.scope.value, true);
    await inactive(
      facts.intent.value.unit,
      expectedCgroup,
      facts.scope.value.active_enter_usec,
      facts.scope.value.cgroup_inode,
    );
    await unchanged();
    return { kind: 'recorded_outcome' as const, recovery_intent: null, recovery_stopped: null };
  }
  const expected = {
    schema_version: 1 as const,
    intent_sha256: facts.intent.sha256,
    launcher_sha256: facts.launcher.sha256,
    scope_sha256: facts.scope.sha256,
    authorization_sha256: facts.authorized?.sha256 ?? null,
    unit: facts.intent.value.unit,
    boot_id: identity.boot_id,
    cgroup: expectedCgroup,
    active_enter_usec: facts.scope.value.active_enter_usec,
    cgroup_inode: facts.scope.value.cgroup_inode,
  };
  if (
    intent &&
    (canonicalJson(toJsonValue({ ...intent.value, ...expected })).hash !== intent.sha256 ||
      intent.value.observer.boot_id !== identity.boot_id)
  ) {
    throw held();
  }
  if (stopped) {
    if (
      !intent ||
      stopped.value.stop_intent_sha256 !== intent.sha256 ||
      (await processStillRunning(launcher))
    ) {
      throw held();
    }
    await inactive(
      expected.unit,
      expectedCgroup,
      intent.value.active_enter_usec,
      intent.value.cgroup_inode,
    );
    await unchanged();
    return {
      kind: 'recovered_scope_stop' as const,
      recovery_intent: intent.value,
      recovery_stopped: stopped.value,
    };
  }
  await assertScopeGeneration(facts.scope.value, true);
  let state = await readRecoveryScope(expected.unit);
  if (!intent) {
    if (state.LoadState === 'loaded' && state.ActiveState === 'active') {
      if (
        state.ControlGroup !== expectedCgroup ||
        !/^[1-9][0-9]*$/u.test(state.ActiveEnterTimestampMonotonic)
      ) {
        throw held();
      }
    } else {
      if (await processStillRunning(launcher)) {
        throw held();
      }
      await inactive(
        expected.unit,
        expectedCgroup,
        expected.active_enter_usec,
        expected.cgroup_inode,
      );
    }
    intent = await sealControllerFile(
      join(directory, 'recovery-stop-intent.json'),
      scopedRecoveryStopIntentSchema,
      {
        ...expected,
        observer: identity,
        observed_at: new Date().toISOString(),
      },
    );
  }
  await unchanged();
  state = await readRecoveryScope(expected.unit);
  if (state.LoadState === 'loaded' && state.ActiveState === 'active') {
    if (
      state.ControlGroup !== expectedCgroup ||
      state.ActiveEnterTimestampMonotonic !== intent.value.active_enter_usec ||
      (await stat(`/sys/fs/cgroup${expectedCgroup}`, { bigint: true })).ino.toString() !==
        intent.value.cgroup_inode
    ) {
      throw held();
    }
    if (await processStillRunning(launcher)) {
      const group = (await readFile(`/proc/${String(launcher.pid)}/cgroup`, 'utf8')).trim();
      if (group !== `0::${expectedCgroup}` && !group.startsWith(`0::${expectedCgroup}/`)) {
        throw held();
      }
    }
    await stopScope(expected.unit, gracefulJournal);
  } else {
    await inactive(
      expected.unit,
      expectedCgroup,
      intent.value.active_enter_usec,
      intent.value.cgroup_inode,
    );
  }
  if (await processStillRunning(launcher)) {
    await signalIdentity(launcher, expected.unit);
  }
  const deadline = Date.now() + 5000;
  while (await processStillRunning(launcher)) {
    if (Date.now() >= deadline) {
      throw held();
    }
    await delay(25);
  }
  await inactive(
    expected.unit,
    expectedCgroup,
    intent.value.active_enter_usec,
    intent.value.cgroup_inode,
  );
  await unchanged();
  const receipt = await sealControllerFile(
    join(directory, 'recovery-stopped.json'),
    scopedRecoveryStoppedSchema,
    {
      schema_version: 1,
      stop_intent_sha256: intent.sha256,
      launcher_dead: true,
      scope_stopped: true,
      cgroup_empty: true,
      observed_at: new Date().toISOString(),
    },
  );
  return {
    kind: 'recovered_scope_stop' as const,
    recovery_intent: intent.value,
    recovery_stopped: receipt.value,
  };
};
