import { lstat, realpath } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { z } from 'zod';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { preparationSliceName, preparationContainerMemory } from '../scope.ts';
import {
  OwnedContainerError,
  containerConfigSchema,
  containerHostSchema,
} from './containers.schema.ts';
import type { ContainerExecution, imageInspectionSchema } from './containers.schema.ts';

const invalid = () => new OwnedContainerError('OWNED_CONTAINER_INVALID');
export const parseContainerArguments = (
  args: readonly string[],
  execution: ContainerExecution = {},
) => {
  if (args[0] !== 'run' || args.some((value) => value.includes('\0'))) {
    throw invalid();
  }
  const values = new Map<string, string>(),
    environment = new Map<string, string>(),
    environmentSources = new Map<string, 'argument' | 'environment'>();
  let removed = false,
    image = '',
    command: string[] = [],
    volume: string | null = null;
  const allowed = new Set([
    '--platform',
    '--network',
    '--user',
    '--env',
    '--volume',
    '--workdir',
    '--entrypoint',
  ]);
  for (let index = 1; index < args.length; index++) {
    const flag = args[index];
    if (!flag) {
      throw invalid();
    }
    if (flag === '--rm') {
      if (removed) {
        throw invalid();
      }
      removed = true;
      continue;
    }
    if (!flag.startsWith('-')) {
      image = flag;
      command = args.slice(index + 1);
      break;
    }
    if (!allowed.has(flag)) {
      throw invalid();
    }
    const value = args[++index];
    if (!value) {
      throw invalid();
    }
    if (flag === '--env') {
      const at = value.indexOf('='),
        key = at < 0 ? value : value.slice(0, at);
      const content = at < 0 ? (execution.env ?? process.env)[key] : value.slice(at + 1);
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ||
        content === undefined ||
        content.includes('\0') ||
        environment.has(key)
      ) {
        throw invalid();
      }
      environment.set(key, content);
      environmentSources.set(key, at < 0 ? 'environment' : 'argument');
    } else {
      if (values.has(flag)) {
        throw invalid();
      }
      values.set(flag, value);
      if (flag === '--volume') {
        volume = value;
      }
    }
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/u.test(image) ||
    (values.has('--network') && values.get('--network') !== 'none')
  ) {
    throw invalid();
  }
  const platform = values.get('--platform');
  if (platform && !['linux/amd64', 'linux/arm64'].includes(platform)) {
    throw invalid();
  }
  const user = values.get('--user');
  if (user && !/^[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)?$/u.test(user)) {
    throw invalid();
  }
  const workdir = values.get('--workdir');
  if (workdir && (!workdir.startsWith('/') || posix.normalize(workdir) !== workdir)) {
    throw invalid();
  }
  const entrypoint = values.get('--entrypoint');
  if (entrypoint && !/^[A-Za-z0-9_./-]+$/u.test(entrypoint)) {
    throw invalid();
  }
  return {
    image,
    command,
    environment,
    environmentSources,
    platform,
    user,
    workdir,
    entrypoint,
    volume,
    network: values.get('--network') ?? 'bridge',
  };
};
export const containerSpecification = async (
  preparation: PreparationOptions,
  name: string,
  operation: string,
  parsed: ReturnType<typeof parseContainerArguments>,
  image: z.infer<typeof imageInspectionSchema>,
) => {
  if (
    (parsed.platform && parsed.platform !== `linux/${image.Architecture}`) ||
    Object.keys(image.Config.Volumes ?? {}).length
  ) {
    throw invalid();
  }
  const binds: string[] = [];
  if (parsed.volume) {
    const [source, target, mode = 'rw', extra] = parsed.volume.split(':');
    if (mode !== 'ro') {
      throw new Error(
        'Hosted preparation cannot use a writable host checkout until its bounded disk lifecycle is available. Submit a published package or native executable instead.',
      );
    }
    if (
      !source ||
      target !== '/checkout' ||
      !['rw', 'ro'].includes(mode) ||
      extra ||
      resolve(source) !== source ||
      !source.startsWith(`${preparation.directory}/`) ||
      (await realpath(source)) !== source
    ) {
      throw invalid();
    }
    const metadata = await lstat(source);
    if (
      metadata.uid !== process.getuid?.() ||
      (!metadata.isFile() && !metadata.isDirectory()) ||
      metadata.isSymbolicLink()
    ) {
      throw invalid();
    }
    binds.push(`${source}:${target}:${mode}`);
  }
  const environment = new Map(
    image.Config.Env.map((value) => {
      const split = value.indexOf('=');
      return [value.slice(0, split), value.slice(split + 1)];
    }),
  );
  for (const [key, value] of parsed.environment) {
    environment.set(key, value);
  }
  const entry = parsed.entrypoint ? [parsed.entrypoint] : image.Config.Entrypoint;
  const command = parsed.command.length ? parsed.command : image.Config.Cmd;
  if (!entry.length && !command.length) {
    throw invalid();
  }
  const config = containerConfigSchema.parse({
    Image: image.Id,
    Env: [...environment]
      .map(([key, value]) => `${key}=${value}`)
      .sort((a, b) => a.localeCompare(b)),
    Entrypoint: entry,
    Cmd: command,
    WorkingDir: parsed.workdir ?? image.Config.WorkingDir,
    User: parsed.user ?? image.Config.User,
    Labels: {
      ...image.Config.Labels,
      'com.malm.evaluation-run': preparation.owner.execution_id,
      'com.malm.request-id': preparation.owner.request_id,
      'com.malm.owner-epoch': String(preparation.owner.owner_epoch),
      'com.malm.preparation-operation': operation,
      'com.malm.preparation-kind': 'probe-v1',
      'com.malm.preparation-owner': canonicalJson(toJsonValue(preparation)).hash,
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
  const HostConfig = containerHostSchema.parse({
    AutoRemove: false,
    Privileged: false,
    RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    NetworkMode: parsed.network,
    Memory: memory,
    MemorySwap: memory,
    NanoCpus: preparation.resources.cpu_millis * 1000000,
    PidsLimit: preparation.resources.pids,
    CapDrop: ['ALL'],
    CapAdd: [],
    SecurityOpt: ['no-new-privileges:true'],
    CgroupParent: preparationSliceName(preparation.owner),
    CgroupnsMode: 'private',
    ReadonlyRootfs: true,
    Tmpfs: {
      '/tmp': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=1777',
      '/home/malm': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=0700,uid=1000,gid=1000',
      '/workspace': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=0700,uid=1000,gid=1000',
      '/logs/agent': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=0700,uid=1000,gid=1000',
    },
    PidMode: '',
    IpcMode: 'private',
    UTSMode: '',
    UsernsMode: '',
    Binds: binds,
    PublishAllPorts: false,
    Devices: [],
    DeviceRequests: [],
    LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
  });
  return {
    spec: toJsonValue({ ...config, HostConfig }),
    environment: Object.fromEntries(environment),
    name,
  };
};
