import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { observePreparationSlice } from '../resources.ts';
import { preparationContainerMemory } from '../scope.ts';
import { parseJson, toJsonValue } from '@malm/contracts';
import { supervisorIdentitySchema } from '@malm/eval-contracts';
import type { JsonValue } from '@malm/contracts';
import type { z } from 'zod';
import {
  OwnedContainerError,
  containerInspectionSchema,
  imageInspectionSchema,
  containerCreateReplySchema,
  containerEmptyReplySchema,
  containerEngineVersionSchema,
} from './containers.schema.ts';

export const dockerEnvironment = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/var/lib/malm',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
};
export const dockerArguments = (args: readonly string[]) => [
  '--host',
  'unix:///var/run/docker.sock',
  ...args,
];
const rawEngineJson = async <T extends z.ZodType>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: JsonValue | null,
  result: T,
  expectedStatus = 200,
  timeout = 5000,
): Promise<z.infer<T>> => {
  if ((!path.startsWith('/v1.56/') && path !== '/version') || path.includes('\0')) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
  const payload = body === null ? null : Buffer.from(JSON.stringify(body));
  if (payload && payload.length > 1024 ** 2) {
    throw new OwnedContainerError('OWNED_CONTAINER_INVALID');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (status: number | null, uncertain: boolean) => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        reject(
          new OwnedContainerError(
            uncertain ? 'OWNED_CONTAINER_UNCERTAIN' : 'OWNED_CONTAINER_ENGINE',
            status,
            uncertain,
          ),
        );
      }
    };
    const connection = request(
      {
        socketPath: '/var/run/docker.sock',
        agent: false,
        path,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== expectedStatus) {
          response.resume();
          fail(status, method !== 'GET' && status >= 500);
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 2 * 1024 ** 2) {
            response.destroy();
            fail(status, method !== 'GET');
          } else {
            chunks.push(chunk);
          }
        });
        response.on('error', () => {
          fail(status, method !== 'GET');
        });
        response.on('aborted', () => {
          fail(status, method !== 'GET');
        });
        response.on('end', () => {
          if (settled) {
            return;
          }
          try {
            const value = result.parse(
              bytes ? parseJson(Buffer.concat(chunks).toString('utf8')) : null,
            );
            settled = true;
            clearTimeout(deadline);
            resolve(value);
          } catch {
            fail(status, method !== 'GET');
          }
        });
      },
    );
    const deadline = setTimeout(() => {
      fail(null, method !== 'GET');
      connection.destroy();
    }, timeout);
    connection.once('error', () => {
      fail(null, method !== 'GET');
    });
    connection.end(payload);
  });
};
export const assertSupportedEngine = async () =>
  rawEngineJson('GET', '/version', null, containerEngineVersionSchema);
export const engineJson = async <T extends z.ZodType>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: JsonValue | null,
  result: T,
  expectedStatus = 200,
  timeout = 5000,
): Promise<z.infer<T>> => {
  if (method !== 'GET') {
    await assertSupportedEngine();
  }
  return rawEngineJson(method, path, body, result, expectedStatus, timeout);
};
export const engineRemove = async (id: string) =>
  engineJson(
    'DELETE',
    `/v1.56/containers/${id}?force=true&v=false`,
    null,
    containerEmptyReplySchema,
    204,
    15000,
  );
export const readContainer = async (identity: string) =>
  engineJson(
    'GET',
    `/v1.56/containers/${encodeURIComponent(identity)}/json`,
    null,
    containerInspectionSchema,
  );
export const readImage = async (identity: string) =>
  engineJson(
    'GET',
    `/v1.56/images/${encodeURIComponent(identity)}/json`,
    null,
    imageInspectionSchema,
  );
export const engineCreate = async (name: string, spec: JsonValue) =>
  engineJson(
    'POST',
    `/v1.56/containers/create?name=${encodeURIComponent(name)}`,
    spec,
    containerCreateReplySchema,
    201,
  );
export const engineStop = async (id: string) =>
  engineJson(
    'POST',
    `/v1.56/containers/${id}/stop?t=5`,
    null,
    containerEmptyReplySchema,
    204,
    12000,
  );
export const engineKill = async (id: string) =>
  engineJson(
    'POST',
    `/v1.56/containers/${id}/kill?signal=SIGKILL`,
    null,
    containerEmptyReplySchema,
    204,
  );
export const dockerCommand = async (
  args: readonly string[],
  options: { maxBuffer?: number; timeout?: number } = {},
) => {
  const maximum = options.maxBuffer ?? 65536;
  const child = spawn('docker', dockerArguments(args), {
    env: dockerEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  let bytes = 0,
    truncated = false;
  const capture = (target: Buffer[]) => (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= maximum) {
      target.push(chunk);
    } else {
      truncated = true;
      child.kill('SIGKILL');
    }
  };
  child.stdout.on('data', capture(stdout));
  child.stderr.on('data', capture(stderr));
  const timer = setTimeout(() => {
    truncated = true;
    child.kill('SIGKILL');
  }, options.timeout ?? 5000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', () => {
      clearTimeout(timer);
      reject(new OwnedContainerError('OWNED_CONTAINER_ENGINE'));
    });
    child.once('close', (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
  return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code, truncated };
};
export const inspectSpec = (container: z.infer<typeof containerInspectionSchema>) =>
  toJsonValue({
    ...container.Config,
    Env: [...container.Config.Env].sort((a, b) => a.localeCompare(b)),
    HostConfig: {
      ...container.HostConfig,
      Tmpfs:
        container.HostConfig.Tmpfs && Object.keys(container.HostConfig.Tmpfs).length
          ? container.HostConfig.Tmpfs
          : undefined,
    },
  });

const held = () => new OwnedContainerError('OWNED_CONTAINER_HELD');
export const containerCgroupPath = (path: string) => {
  if (!/^\/malmprep[a-f0-9]{32}e[1-9][0-9]*\.slice\/docker-[a-f0-9]{64}\.scope$/u.test(path)) {
    throw held();
  }
  return `/sys/fs/cgroup${path}`;
};
export const observeContainerProcess = async (
  preparation: PreparationOptions,
  container: z.infer<typeof containerInspectionSchema>,
) => {
  const resource = await observePreparationSlice(preparation),
    pid = container.State.Pid;
  const expected = `${resource.active.cgroup}/docker-${container.Id}.scope`;
  if (
    !container.State.Running ||
    pid < 1 ||
    container.HostConfig.CgroupParent !== resource.active.unit
  ) {
    throw held();
  }
  const before = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const group = (await readFile(`/proc/${String(pid)}/cgroup`, 'utf8')).trim();
  const [events, memory, swap, pids, cpu] = await Promise.all(
    ['cgroup.events', 'memory.max', 'memory.swap.max', 'pids.max', 'cpu.max'].map((file) =>
      readFile(join(containerCgroupPath(expected), file), 'utf8'),
    ),
  );
  const pair = cpu?.trim().split(' ');
  if (
    group !== `0::${expected}` ||
    !/^populated 1$/mu.test(events ?? '') ||
    memory?.trim() !== String(preparationContainerMemory(preparation.resources.memory_mib)) ||
    swap?.trim() !== '0' ||
    pids?.trim() !== String(preparation.resources.pids) ||
    pair?.length !== 2 ||
    !pair.every((value) => /^[0-9]+$/u.test(value)) ||
    BigInt(pair[0] ?? '') * 1000n !==
      BigInt(preparation.resources.cpu_millis) * BigInt(pair[1] ?? '')
  ) {
    throw held();
  }
  const after = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
  const start = before.slice(before.lastIndexOf(')') + 2).split(' ')[19];
  if (start !== after.slice(after.lastIndexOf(')') + 2).split(' ')[19]) {
    throw held();
  }
  await observePreparationSlice(preparation);
  return {
    process: supervisorIdentitySchema.parse({ boot_id: boot, pid, start_ticks: start }),
    cgroup: expected,
  };
};
