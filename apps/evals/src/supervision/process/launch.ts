import { constants } from 'node:fs';
import { open, mkdir, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, parseJson, sha256, toJsonValue } from '@malm/contracts';
import { scopedLaunchScopeSchema } from '@malm/eval-contracts';
import type { z } from 'zod';
import { durableDirectory } from '../journal.ts';
import { syncDirectory } from '../../storage/io/atomic-file.ts';
import { processIdentity, processStillRunning } from '../../runtime/linux-process.ts';
import {
  scopedLaunchIntentSchema,
  scopedLauncherSchema,
  scopedAuthorizationSchema,
  scopedLaunchOutcomeSchema,
} from './process.schema.ts';
import {
  activeScopeIdentity,
  assertLauncherScope,
  assertScopeGeneration,
  readRecoveryScope,
} from './scope-identity.ts';
import type { supervisorIdentitySchema } from '@malm/eval-contracts';
import { verifyScopeResourceLimits } from './resources.ts';
import { errorCode } from '@malm/os-compat';

const immutable = async <T extends z.ZodObject>(
  directory: string,
  name: string,
  schema: T,
  input: z.input<T>,
) => {
  const value = schema.parse(input);
  const body = canonicalJson(toJsonValue(value));
  const file = await open(
    join(directory, name),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(body.bytes);
    await file.chmod(0o400);
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(directory);
  return { value, sha256: body.hash };
};
const read = async <T extends z.ZodType>(directory: string, name: string, schema: T) => {
  const info = await lstat(directory);
  const uid = process.getuid?.();
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || info.mode & 0o077) {
    throw new Error('Scoped launch directory is not private.');
  }
  const file = await open(
    join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o777) !== 0o400 || stat.size > 16384) {
      throw new Error('Scoped launch fact is not sealed and bounded.');
    }
    const buffer = Buffer.alloc(16385);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    const after = await file.stat();
    if (
      length !== stat.size ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs ||
      after.mode !== stat.mode ||
      after.uid !== stat.uid
    ) {
      throw new Error('Scoped launch fact changed while reading.');
    }
    const body = buffer.subarray(0, length);
    return { value: schema.parse(parseJson(body.toString('utf8'))), sha256: sha256(body) };
  } finally {
    await file.close();
  }
};
const optional = async <T extends z.ZodType>(directory: string, name: string, schema: T) => {
  try {
    return await read(directory, name, schema);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }
    throw error;
  }
};
export const readScopedLaunch = async (directory: string) => {
  // An absent intent is an error, including for releases predating launch facts.
  const intent = await read(directory, 'intent.json', scopedLaunchIntentSchema);
  const launcher = await optional(directory, 'launcher.json', scopedLauncherSchema);
  const scope = await optional(directory, 'scope.json', scopedLaunchScopeSchema);
  const authorized = await optional(directory, 'authorized.json', scopedAuthorizationSchema);
  const outcome = await optional(directory, 'outcome.json', scopedLaunchOutcomeSchema);
  if (
    (launcher && launcher.value.intent_sha256 !== intent.sha256) ||
    (scope &&
      (!launcher ||
        scope.value.intent_sha256 !== intent.sha256 ||
        scope.value.launcher_sha256 !== launcher.sha256 ||
        scope.value.unit !== intent.value.unit ||
        scope.value.boot_id !== intent.value.controller.boot_id)) ||
    (authorized?.value.scope_sha256 &&
      (!scope || authorized.value.scope_sha256 !== scope.sha256)) ||
    ((intent.value.preparation_protocol || intent.value.task_enforcement) &&
      authorized &&
      (!scope || authorized.value.scope_sha256 !== scope.sha256)) ||
    (authorized &&
      (!launcher ||
        authorized.value.intent_sha256 !== intent.sha256 ||
        authorized.value.launcher_sha256 !== launcher.sha256)) ||
    (outcome &&
      (outcome.value.intent_sha256 !== intent.sha256 ||
        outcome.value.launcher_sha256 !== (launcher?.sha256 ?? null) ||
        outcome.value.authorization_sha256 !== (authorized?.sha256 ?? null) ||
        outcome.value.start_authority !== (authorized ? 'may_have_started' : 'not_authorized')))
  ) {
    throw new Error('Scoped launch facts changed.');
  }
  return { intent, launcher, scope, authorized, outcome };
};
export const beginScopedLaunch = async (
  logDirectory: string,
  input: Omit<
    z.input<typeof scopedLaunchIntentSchema>,
    'schema_version' | 'controller' | 'created_at' | 'entry_sha256'
  >,
) => {
  await durableDirectory(logDirectory);
  const directory = join(logDirectory, 'launch');
  await mkdir(directory, { mode: 0o700 });
  await syncDirectory(logDirectory);
  const intent = await immutable(directory, 'intent.json', scopedLaunchIntentSchema, {
    ...input,
    schema_version: 1,
    entry_sha256: sha256(await readFile(input.entry)),
    controller: await processIdentity(),
    created_at: new Date().toISOString(),
  });
  return { directory, intent_sha256: intent.sha256 };
};
const unchanged = async (facts: Awaited<ReturnType<typeof beginScopedLaunch>>) => {
  const current = await readScopedLaunch(facts.directory);
  if (current.intent.sha256 !== facts.intent_sha256) {
    throw new Error('Scoped launch intent changed.');
  }
  return current;
};
export const recordScopedLauncher = async (
  facts: Awaited<ReturnType<typeof beginScopedLaunch>>,
  identity: z.infer<typeof supervisorIdentitySchema>,
) => {
  const current = await unchanged(facts);
  if (current.launcher || current.authorized || current.outcome) {
    throw new Error('Scoped launcher identity cannot be reused.');
  }
  return immutable(facts.directory, 'launcher.json', scopedLauncherSchema, {
    schema_version: 1,
    intent_sha256: facts.intent_sha256,
    identity,
    recorded_at: new Date().toISOString(),
  });
};
export const recordScopedLaunchScope = async (
  facts: Awaited<ReturnType<typeof beginScopedLaunch>>,
) => {
  const current = await unchanged(facts);
  if (!current.launcher || current.scope || current.authorized || current.outcome) {
    throw new Error('Scoped generation cannot be reused.');
  }
  const unit = current.intent.value.unit;
  const cgroup = current.intent.value.parent_slice
    ? `/${current.intent.value.parent_slice}/${unit}`
    : (await readRecoveryScope(unit)).ControlGroup;
  const identity = await activeScopeIdentity(unit, cgroup);
  await assertLauncherScope(current.launcher.value.identity, cgroup);
  return immutable(facts.directory, 'scope.json', scopedLaunchScopeSchema, {
    schema_version: 1,
    intent_sha256: facts.intent_sha256,
    launcher_sha256: current.launcher.sha256,
    unit,
    boot_id: current.launcher.value.identity.boot_id,
    ...identity,
    observed_at: new Date().toISOString(),
  });
};
export const authorizeScopedLaunch = async (
  facts: Awaited<ReturnType<typeof beginScopedLaunch>>,
) => {
  const current = await unchanged(facts);
  if (
    !current.launcher ||
    ((current.intent.value.preparation_protocol || current.intent.value.task_enforcement) &&
      !current.scope) ||
    current.authorized ||
    current.outcome ||
    !(await processStillRunning(current.launcher.value.identity)) ||
    sha256(await readFile(current.intent.value.entry)) !== current.intent.value.entry_sha256
  ) {
    throw new Error('Scoped launch cannot be authorized.');
  }
  if (current.scope) {
    await assertScopeGeneration(current.scope.value);
    await assertLauncherScope(current.launcher.value.identity, current.scope.value.cgroup);
    if (current.intent.value.task_enforcement) {
      await verifyScopeResourceLimits(current.scope.value, current.intent.value.task_enforcement);
    }
  }
  const authorization = await immutable(
    facts.directory,
    'authorized.json',
    scopedAuthorizationSchema,
    {
      schema_version: 1,
      intent_sha256: facts.intent_sha256,
      launcher_sha256: current.launcher.sha256,
      ...(current.scope ? { scope_sha256: current.scope.sha256 } : {}),
      start_authority: 'may_have_started',
      authorized_at: new Date().toISOString(),
    },
  );
  const persisted = await unchanged(facts);
  if (persisted.outcome || persisted.authorized?.sha256 !== authorization.sha256) {
    throw new Error('Scoped launch authorization changed.');
  }
  return authorization;
};
export const finishScopedLaunch = async (
  facts: Awaited<ReturnType<typeof beginScopedLaunch>>,
  input: Pick<
    z.input<typeof scopedLaunchOutcomeSchema>,
    'exit_code' | 'launcher_closed' | 'scope_observed' | 'scope_stopped' | 'failure_reason'
  >,
) => {
  const current = await unchanged(facts);
  if (current.outcome) {
    throw new Error('Scoped launch outcome already exists.');
  }
  return immutable(facts.directory, 'outcome.json', scopedLaunchOutcomeSchema, {
    ...input,
    schema_version: 1,
    intent_sha256: facts.intent_sha256,
    launcher_sha256: current.launcher?.sha256 ?? null,
    authorization_sha256: current.authorized?.sha256 ?? null,
    start_authority: current.authorized ? 'may_have_started' : 'not_authorized',
    completed_at: new Date().toISOString(),
  });
};
