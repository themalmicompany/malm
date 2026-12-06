import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { dockerEnvironment, dockerArguments } from '../../containers/engine.ts';
import { OwnedContainerError } from '../../containers/containers.schema.ts';

const execute = promisify(execFile);
const property = async (unit: string, name: string) =>
  (
    await execute('systemctl', ['show', unit, `--property=${name}`, '--value'], {
      env: dockerEnvironment,
      timeout: 5000,
      maxBuffer: 4096,
    })
  ).stdout.trim();

export const builderClientScopeClosed = async (unit: string) => {
  const state = await property(unit, 'ActiveState');
  return state === 'inactive' || state === 'failed';
};

export const stopBuilderClientScope = async (
  unit: string,
  parent: string,
  closed: () => boolean,
) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const loaded = await property(unit, 'LoadState');
    if (loaded === 'loaded') {
      const description = await property(unit, 'Description');
      const group = await property(unit, 'ControlGroup');
      if (description !== 'Malm-owned-Buildx-client' || (group && group !== `/${parent}/${unit}`)) {
        throw new OwnedContainerError('OWNED_CONTAINER_HELD');
      }
      await execute('systemctl', ['stop', unit], {
        env: dockerEnvironment,
        timeout: 10_000,
        maxBuffer: 4096,
      });
      return;
    }
    if (loaded !== 'not-found') {
      throw new OwnedContainerError('OWNED_CONTAINER_HELD');
    }
    if (closed()) {
      return;
    }
    await setTimeout(25);
  }
  throw new OwnedContainerError('OWNED_CONTAINER_HELD');
};

export const builderClientCommand = (args: readonly string[], fileLimit?: number) => {
  if (fileLimit === undefined) {
    return ['docker', ...dockerArguments(args)];
  }
  if (!Number.isSafeInteger(fileLimit) || fileLimit < 1) {
    throw new OwnedContainerError('OWNED_CONTAINER_HELD');
  }
  const limit =
    'import os,resource,sys;limit=int(sys.argv[1]);resource.setrlimit(resource.RLIMIT_FSIZE,(limit,limit));os.execvp(sys.argv[2],sys.argv[2:])';
  return [
    '/usr/bin/python3',
    '-I',
    '-B',
    '-c',
    limit,
    String(fileLimit),
    'docker',
    ...dockerArguments(args),
  ];
};
