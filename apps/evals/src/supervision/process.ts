import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import { parseJson, canonicalJson, toJsonValue, sha256 } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import type { executionResourcesSchema } from '@malm/eval-contracts';
import { stdinChunkSchema } from './assignment.schema.ts';
import { supervisorIdentitySchema, preparationProgressEventSchema } from '@malm/eval-contracts';
import { writePrivateJson } from './state.ts';
import {
  inspectScope,
  scopeObserved,
  scopeStopped,
  stopScope,
  signalIdentity,
} from './process/scope.ts';
import {
  processLifecycleSchema,
  scopedLaunchIntentSchema,
  unitSchema,
} from './process/process.schema.ts';
import {
  beginScopedLaunch,
  recordScopedLauncher,
  recordScopedLaunchScope,
  authorizeScopedLaunch,
  finishScopedLaunch,
} from './process/launch.ts';
import * as scopeIdentity from './process/scope-identity.ts';
import { scopeResourceProperties } from './process/resources.ts';
export { executionUnit, scopeStopped } from './process/scope.ts';
export const runScoped = async (options: {
  entry: string;
  unit: string;
  body: JsonValue;
  environment: Record<string, string>;
  resources: z.infer<typeof executionResourcesSchema>;
  signal: AbortSignal;
  log_directory: string;
  graceful_journal?: string;
  redaction_values?: string[];
  parent_slice?: string;
  preparation_protocol?: 'owner_before_work_v1';
  beforeSpawn?: () => Promise<void>;
  onPreparationProgress?: (stage: z.infer<typeof preparationProgressEventSchema>) => void;
  task_binding_sha256?: z.infer<typeof scopedLaunchIntentSchema>['task_binding_sha256'];
  task_enforcement?: z.infer<typeof scopedLaunchIntentSchema>['task_enforcement'];
}) => {
  if (options.parent_slice) {
    scopedLaunchIntentSchema.shape.parent_slice.parse(options.parent_slice);
    const scope = unitSchema
      .parse(options.unit)
      .match(/^malm-prepare-([a-f0-9-]{36})-([1-9][0-9]*)\.scope$/u);
    if (
      !scope ||
      options.parent_slice !==
        `malmprep${(scope[1] ?? '').replaceAll('-', '')}e${scope[2] ?? ''}.slice`
    ) {
      throw new Error('Preparation scope and parent resource identity must match.');
    }
  }
  options.signal.throwIfAborted();
  const payload = Buffer.from(JSON.stringify(options.body));
  if (payload.length > 1024 ** 2) {
    throw new Error('Worker stdin exceeds its bound.');
  }
  if ((await inspectScope(options.unit)).LoadState !== 'not-found' || scopeObserved(options.unit)) {
    throw new Error('Worker scope identity cannot be reused.');
  }
  options.signal.throwIfAborted();
  const childEnvironment = { ...options.environment, ...scopeIdentity.scopedWorkerEnvironment };
  const facts = await beginScopedLaunch(options.log_directory, {
    unit: options.unit,
    entry: options.entry,
    payload_sha256: sha256(payload),
    environment_sha256: canonicalJson(toJsonValue(childEnvironment)).hash,
    resources: options.resources,
    task_binding_sha256: options.task_binding_sha256,
    ...(options.task_enforcement ? { task_enforcement: options.task_enforcement } : {}),
    ...(options.preparation_protocol ? { preparation_protocol: options.preparation_protocol } : {}),
    ...(options.parent_slice ? { parent_slice: options.parent_slice } : {}),
  });
  await options.beforeSpawn?.();
  options.signal.throwIfAborted();
  const child = spawn(
    'systemd-run',
    [
      '--quiet',
      '--scope',
      '--collect',
      `--unit=${options.unit}`,
      `--slice=${options.parent_slice ?? 'system.slice'}`,
      ...scopeResourceProperties(options.resources, options.task_enforcement),
      process.execPath,
      '--input-type=module',
      '-e',
      scopeIdentity.scopedEntryGate,
      options.entry,
      options.unit,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], env: childEnvironment },
  );
  const output: Buffer[] = [],
    errors: Buffer[] = [];
  const lifecycle = processLifecycleSchema.parse({
    bytes: 0,
    code: null,
    reason: '',
    exited: false,
    closed: false,
    launch: null,
  });
  let scopeFact: Awaited<ReturnType<typeof recordScopedLaunchScope>> | null = null;
  let wake: () => void = () => {};
  const interrupted = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const interrupt = (value: string) => {
    lifecycle.reason ||= value;
    wake();
  };
  const abort = () => {
    interrupt(
      options.signal.reason instanceof Error && options.signal.reason.name === 'TimeoutError'
        ? 'timeout'
        : 'aborted',
    );
  };
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) {
    abort();
  }
  const capture = (target: Buffer[]) => (chunk: Uint8Array) => {
    const value = Buffer.from(stdinChunkSchema.parse(chunk));
    lifecycle.bytes += value.length;
    if (lifecycle.bytes <= 2 * 1024 ** 2) {
      target.push(value);
    } else {
      interrupt('output_limit');
    }
  };
  child.stdout.on('data', capture(output));
  child.stderr.on('data', capture(errors));
  let progressLine = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (!options.onPreparationProgress) {
      return;
    }
    progressLine += chunk.toString('utf8');
    const lines = progressLine.split('\n');
    progressLine = (lines.pop() ?? '').slice(-512);
    for (const line of lines) {
      if (line.length > 256) {
        continue;
      }
      try {
        const value = parseJson(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          continue;
        }
        const stage = preparationProgressEventSchema.safeParse(value['malm_preparation_progress']);
        if (stage.success) {
          options.onPreparationProgress(stage.data);
        }
      } catch {
        /* Diagnostic text is not a progress event. */
      }
    }
  });
  child.stdin.on('error', () => {});
  const ended = new Promise<void>((resolve) => {
    child.once('error', () => {
      lifecycle.reason ||= 'spawn_failed';
      lifecycle.exited = true;
      resolve();
    });
    child.once('exit', (value) => {
      lifecycle.code = value;
      lifecycle.exited = true;
      resolve();
    });
  });
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      lifecycle.closed = true;
      resolve();
    });
  });
  try {
    if (child.pid) {
      const stat = await readFile(`/proc/${String(child.pid)}/stat`, 'utf8').catch(() => '');
      if (
        stat &&
        stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] === String(process.pid) &&
        (await readFile(`/proc/${String(child.pid)}/cmdline`, 'utf8').catch(() => ''))
          .split('\0')
          .includes(options.unit)
      ) {
        lifecycle.launch = supervisorIdentitySchema.parse({
          boot_id: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
          pid: child.pid,
          start_ticks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
        });
      }
    }
    if (lifecycle.launch) {
      await recordScopedLauncher(facts, lifecycle.launch);
    } else {
      interrupt('launcher_identity_missing');
    }
    const startup = Date.now() + 10000;
    while (!lifecycle.exited && !lifecycle.reason) {
      const state = await inspectScope(options.unit);
      if (state.LoadState === 'loaded' && state.ActiveState === 'active' && state.ControlGroup) {
        if (options.parent_slice && !state.ControlGroup.startsWith(`/${options.parent_slice}/`)) {
          interrupt('parent_resource_mismatch');
        }
        break;
      }
      if (Date.now() >= startup) {
        interrupt('startup_timeout');
        break;
      }
      await delay(25);
    }
    const gateAllowed = () => !lifecycle.exited && !lifecycle.reason && !options.signal.aborted;
    if (gateAllowed()) {
      scopeFact = await recordScopedLaunchScope(facts);
      if (gateAllowed()) {
        await authorizeScopedLaunch(facts);
      }
      if (gateAllowed()) {
        child.stdin.end(Buffer.concat([Buffer.from('1'), payload]));
      }
    }
    await Promise.race([ended, interrupted]);
  } catch {
    lifecycle.reason ||= 'lifecycle_failed';
  } finally {
    options.signal.removeEventListener('abort', abort);
  }
  let stopped = false;
  try {
    const state = await inspectScope(options.unit);
    if (
      lifecycle.exited &&
      !lifecycle.reason &&
      state.ControlGroup &&
      /^populated 1$/mu.test(
        await readFile(`/sys/fs/cgroup${state.ControlGroup}/cgroup.events`, 'utf8').catch(() => ''),
      )
    ) {
      lifecycle.reason = 'left_descendants';
    }
    if (scopeFact) {
      await scopeIdentity.assertScopeGeneration(scopeFact.value, true);
    } else if (options.preparation_protocol) {
      throw new Error('Preparation scope generation was not sealed.');
    }
    if (state.LoadState === 'loaded' || scopeObserved(options.unit)) {
      await stopScope(
        options.unit,
        lifecycle.reason && !lifecycle.exited ? options.graceful_journal : undefined,
      );
      stopped = await scopeStopped(options.unit);
    } else if (lifecycle.launch) {
      await signalIdentity(lifecycle.launch);
    }
    await Promise.race([
      closed,
      delay(5000).then(() => {
        throw new Error('Worker launcher did not close.');
      }),
    ]);
    if (!stopped) {
      throw new Error('Worker scope stop could not be proven.');
    }
  } catch {
    lifecycle.reason ||= 'stop_unproven';
    if (lifecycle.launch) {
      await signalIdentity(lifecycle.launch).catch(() => {});
    }
  }
  const redact = (value: Buffer[]) => {
    let text = Buffer.concat(value).toString('utf8');
    for (const secret of [
      ...Object.values(options.environment),
      ...(options.redaction_values ?? []),
    ].filter(Boolean)) {
      text = text.replaceAll(secret, '[REDACTED]');
    }
    return text;
  };
  await writePrivateJson(join(options.log_directory, 'process.json'), {
    code: lifecycle.code,
    stdout: redact(output),
    stderr: redact(errors),
    unit: options.unit,
    scope_observed: scopeObserved(options.unit),
    output_truncated: lifecycle.bytes > 2 * 1024 ** 2,
    failure_reason: lifecycle.reason || null,
  });
  const finish = (reason: string | null) =>
    finishScopedLaunch(facts, {
      exit_code: lifecycle.code,
      launcher_closed: lifecycle.closed,
      scope_observed: scopeObserved(options.unit),
      scope_stopped: stopped,
      failure_reason: reason,
    });
  if (lifecycle.code !== 0 || lifecycle.reason || lifecycle.bytes > 2 * 1024 ** 2) {
    await finish(lifecycle.reason || 'nonzero_exit');
    throw new Error('Worker process failed; inspect its private process record.');
  }
  let reply: JsonValue;
  try {
    reply = parseJson(Buffer.concat(output).toString('utf8'));
  } catch {
    await finish('invalid_reply');
    throw new Error('Worker reply was not valid JSON; inspect its private process record.');
  }
  await finish(null);
  return reply;
};
