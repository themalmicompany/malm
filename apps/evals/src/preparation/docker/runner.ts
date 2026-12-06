import type { z } from 'zod';
import type { dockerBytesSchema, dockerTextSchema } from './context.schema.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { currentPreparationDocker, performPreparationDocker } from './context.ts';
import { containerExecutionSchema } from './containers/containers.schema.ts';
import type { ContainerExecution } from './containers/containers.schema.ts';
import { runOwnedPreparationContainer } from './containers/run.ts';
import { dockerArguments, dockerEnvironment } from './containers/engine.ts';
import { unfenced } from './containers/journal.ts';
import { runOwnedPreparationBuild } from './build/builder.ts';
import { runLocalBuildCommand } from '../runtime/local-build-command.ts';
import { PreparationPodError } from './pods/pods.schema.ts';
import { preparationPodImageUnverified } from './pods/pod-spec.ts';
import { runOwnedPreparationPod } from './pods/run.ts';
import { preparationPodContainersUnavailable, preparationPodRunner } from '../pod-mode.ts';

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
  let result: z.infer<typeof dockerBytesSchema>;
  if (!context) {
    if (preparationPodRunner() === 'pod') {
      throw preparationPodContainersUnavailable();
    }
    if (options.logPath) {
      await runLocalBuildCommand('docker', [...args], options.logPath);
      result = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } else {
      result = await execute('docker', [...args], {
        encoding: 'buffer',
        ...(options.env ? { env: options.env } : {}),
        ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  } else {
    result = await performPreparationDocker(context, async (scopeSignal) => {
      const execution = {
        ...options,
        signal: AbortSignal.any([scopeSignal, ...(options.signal ? [options.signal] : [])]),
      };
      if (context.runner === 'pod') {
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
      }
      await unfenced(context.preparation);
      if (args[0] === 'run') {
        return runOwnedPreparationContainer(context.preparation, args, execution);
      }
      if (args[0] === 'build') {
        return runOwnedPreparationBuild(context.preparation, args, execution);
      }
      if (args[0] === 'image' && ['ls', 'inspect'].includes(args[1] ?? '') && !options.logPath) {
        return execute('docker', dockerArguments(args), {
          encoding: 'buffer',
          env: dockerEnvironment,
          timeout: 10000,
          maxBuffer: options.maxBuffer ?? 1024 ** 2,
          signal: execution.signal,
        });
      }
      throw new Error('Hosted preparation Docker operation is unsupported.');
    });
  }
  return options.encoding === 'buffer'
    ? result
    : { stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8') };
}
