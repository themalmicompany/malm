import type { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { dockerBytesSchema, dockerTextSchema } from './context.schema.ts';
import { currentPreparationDocker, performPreparationDocker } from './context.ts';
import { containerExecutionSchema } from './containers/containers.schema.ts';
import type { ContainerExecution } from './containers/containers.schema.ts';
import { PreparationPodError } from './pods/pods.schema.ts';
import { preparationPodImageUnverified } from './pods/pod-spec.ts';
import { runOwnedPreparationPod } from './pods/run.ts';
import { runLocalBuildCommand } from '../runtime/local-build-command.ts';
import { inPreparationPod, preparationPodContainersUnavailable } from '../pod-mode.ts';

const execute = promisify(execFile);

export function executePreparationDocker(
  args: readonly string[],
  options: ContainerExecution & { encoding: 'buffer' },
): Promise<z.infer<typeof dockerBytesSchema>>;
export function executePreparationDocker(
  args: readonly string[],
  options?: ContainerExecution & { encoding?: 'utf8' },
): Promise<z.infer<typeof dockerTextSchema>>;
export async function executePreparationDocker(
  args: readonly string[],
  input: ContainerExecution = {},
): Promise<z.infer<typeof dockerBytesSchema> | z.infer<typeof dockerTextSchema>> {
  const options = containerExecutionSchema.parse(input),
    context = currentPreparationDocker();
  if (!context) {
    if (inPreparationPod()) {
      throw preparationPodContainersUnavailable();
    }
    // The local runtime-image build (infra/images) runs Docker on this machine, outside any preparation.
    let local: z.infer<typeof dockerBytesSchema>;
    if (options.logPath) {
      await runLocalBuildCommand('docker', [...args], options.logPath);
      local = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } else {
      local = await execute('docker', [...args], {
        encoding: 'buffer',
        ...(options.env ? { env: options.env } : {}),
        ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
    return options.encoding === 'buffer'
      ? local
      : { stdout: local.stdout.toString('utf8'), stderr: local.stderr.toString('utf8') };
  }
  const result = await performPreparationDocker(context, async (scopeSignal) => {
    const execution = {
      ...options,
      signal: AbortSignal.any([scopeSignal, ...(options.signal ? [options.signal] : [])]),
    };
    if (args[0] === 'run') {
      return runOwnedPreparationPod(context.preparation, args, execution);
    }
    if (args[0] === 'image' && ['ls', 'inspect'].includes(args[1] ?? '') && !options.logPath) {
      // Without a Docker daemon or registry access pod mode cannot verify an
      // image, so it never answers as if one exists.
      throw new PreparationPodError(
        'PREPARATION_POD_IMAGE_UNVERIFIED',
        preparationPodImageUnverified,
      );
    }
    throw preparationPodContainersUnavailable();
  });
  return options.encoding === 'buffer'
    ? result
    : { stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8') };
}
