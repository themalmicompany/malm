import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, parseJson, toJsonValue } from '@malm/contracts';
import type { controllerCaptureInvocationSchema } from '@malm/eval-contracts';
import {
  controllerCaptureResultSchema,
  controllerScopeSchema,
  controllerTrialCheckpointSchema,
  nativeCheckpointLimits,
} from '@malm/eval-contracts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import {
  controllerChildEnvironment,
  controllerKubectl,
  controllerKubectlArgs,
  controllerKubernetesKubeconfig,
  kubernetesControl,
} from '../control.ts';
import { ownedComputeUid } from '../runtime/compute-access.ts';
import { stopComputeRuntime } from '../runtime/compute-lifecycle.ts';
import { computeCaptureExecSchema, computeStopProofSchema } from '../runtime/compute.schema.ts';
import type { ComputeAllocation } from '../runtime/compute.schema.ts';
import { optionalControllerFact, readControllerFact, saveControllerFact } from '../state.ts';
import { captureVault, openCaptureFile, takeCaptureCustody } from './files.ts';

const seal = async (path: string): Promise<void> => {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await seal(join(path, entry.name));
    }
  }
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.chmod(0o500);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

export const downloadComputeCapture = async (
  config: ExecutionControllerConfig,
  allocation: ComputeAllocation,
  expected: z.infer<typeof controllerCaptureInvocationSchema>['collection']['identity'],
  root: string,
  signal: AbortSignal,
  expectedSha256?: string,
) => {
  signal.throwIfAborted();
  const scope = controllerScopeSchema.strip().parse(expected);
  const name = 'capture-' + canonicalJson(toJsonValue(scope)).hash.slice(0, 32);
  const journal = join(
    config.CONTROLLER_STATE_DIRECTORY,
    'compute',
    allocation.name,
    'captures',
    name,
  );
  const exec = await readControllerFact(
    join(journal, 'exec-requested.json'),
    computeCaptureExecSchema,
  );
  if (
    !isDeepStrictEqual(exec.scope, scope) ||
    !isDeepStrictEqual(exec.placement, allocation.placement) ||
    exec.artifact_sha256 !== config.CONTROLLER_RUNTIME_SHA256
  ) {
    throw new Error('Compute export requires the original capture pod and release.');
  }
  const original = await stopComputeRuntime(config, allocation);
  const namespace = allocation.namespace;
  const vault = await captureVault(root);
  const sealed = join(vault, 'sealed');
  const identity = { ...original.identity, name, uid: exec.uid };
  const stopPath = join(journal, 'capture-stopped.json');
  const finish = async () => {
    const saved = await optionalControllerFact(stopPath, computeStopProofSchema);
    const proof =
      saved ??
      computeStopProofSchema.parse(
        await kubernetesControl(config, {
          protocol: 'controller_compute_v1',
          operation: 'stop',
          kubeconfig: controllerKubernetesKubeconfig(config),
          identity,
        }),
      );
    if (!isDeepStrictEqual(proof.identity, identity)) {
      throw new Error('Capture stop proof differs from the exported pod.');
    }
    if (!saved) {
      await saveControllerFact(stopPath, proof);
    }
  };
  const verifyManifest = (bytes: Buffer) => {
    const manifest = controllerTrialCheckpointSchema.parse(parseJson(bytes.toString('utf8')));
    const serialized = canonicalJson(toJsonValue(manifest));
    const observed = Object.fromEntries(
      Object.entries(manifest).filter(([key]) => key in expected),
    );
    if (
      !bytes.equals(serialized.bytes) ||
      !isDeepStrictEqual(observed, expected) ||
      manifest.release_hash !== exec.artifact_sha256 ||
      (expectedSha256 && serialized.hash !== expectedSha256)
    ) {
      throw new Error('Compute export manifest differs from the acknowledged scope.');
    }
    return controllerCaptureResultSchema.parse({
      protocol: 'controller_capture_v1',
      directory: sealed,
      manifest,
      sha256: serialized.hash,
    });
  };
  const previous = await lstat(sealed).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (previous) {
    if (!previous.isDirectory() || previous.uid !== 0 || previous.mode & 0o222) {
      throw new Error('Retained compute checkpoint is outside controller custody.');
    }
    const info = await lstat(join(sealed, 'manifest.json'));
    if (info.size > nativeCheckpointLimits.metadata) {
      throw new Error('Retained compute checkpoint exceeds its manifest allowance.');
    }
    const handle = await openCaptureFile(sealed, 'manifest.json', info.size);
    let result;
    try {
      result = verifyManifest(await handle.readFile());
    } finally {
      await handle.close();
    }
    for (const entry of result.manifest.files) {
      signal.throwIfAborted();
      const file = await openCaptureFile(sealed, 'files/' + entry.path, entry.bytes);
      const hash = createHash('sha256');
      try {
        for await (const bytes of file.createReadStream({ autoClose: false })) {
          if (!Buffer.isBuffer(bytes)) {
            throw new Error('Retained compute checkpoint is not binary.');
          }
          hash.update(bytes);
        }
      } finally {
        await file.close();
      }
      if (hash.digest('hex') !== entry.sha256) {
        throw new Error('Retained compute checkpoint differs from its sealed inventory.');
      }
    }
    await finish();
    return result;
  }
  const pod = parseJson(
    (await controllerKubectl(config, ['-n', namespace, 'get', 'pod', name, '-o', 'json'])).stdout,
  );
  if (ownedComputeUid(pod, { name, namespace, intent_id: allocation.intent_id }) !== exec.uid) {
    throw new Error('Compute export pod identity changed.');
  }
  signal.throwIfAborted();
  const staged = await mkdtemp(join(vault, '.incoming-'));
  const child = spawn(
    config.CONTROLLER_KUBECTL,
    [
      ...controllerKubectlArgs(config),
      '-n',
      namespace,
      'exec',
      'pod/' + name,
      '-c',
      'runtime',
      '--',
      '/usr/local/bin/node',
      '/opt/malm/eval/dist/trial-capture.js',
      '--compute-export',
      scope.trial_id,
      String(scope.attempt),
    ],
    {
      env: controllerChildEnvironment(config),
      stdio: ['ignore', 'pipe', 'ignore'],
      signal,
    },
  );
  const ended = new Promise<number | null>((resolve) => {
    child.once('error', () => {
      resolve(null);
    });
    child.once('close', resolve);
  });
  const chunks = child.stdout[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  const next = async () => {
    const result = await chunks.next();
    if (result.done) {
      return false;
    }
    const value: unknown = result.value;
    if (!Buffer.isBuffer(value)) {
      throw new Error('Compute export stream is not binary.');
    }
    pending = value;
    return true;
  };
  const line = async (limit: number) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      if (!pending.length && !(await next())) {
        throw new Error('Compute export ended before its manifest.');
      }
      const newline = pending.indexOf(10);
      const part = newline < 0 ? pending : pending.subarray(0, newline);
      bytes += part.length;
      if (bytes > limit) {
        throw new Error('Compute export header exceeds its allowance.');
      }
      parts.push(part);
      pending = newline < 0 ? Buffer.alloc(0) : pending.subarray(newline + 1);
      if (newline >= 0) {
        return Buffer.concat(parts, bytes);
      }
    }
  };
  const writeFile = async (path: string, content: Buffer) => {
    const file = await open(path, 'wx', 0o400);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
  };
  try {
    if ((await line(128)).toString('utf8') !== 'ready ' + exec.uid + ' ' + exec.artifact_sha256) {
      throw new Error('Compute export stream belongs to another pod or release.');
    }
    const manifestBytes = await line(nativeCheckpointLimits.metadata);
    if (manifestBytes.equals(Buffer.from('checkpoint missing'))) {
      if (pending.length || (await next()) || (await ended) !== 0) {
        throw new Error('Compute checkpoint absence was not confirmed.');
      }
      return null;
    }
    const result = verifyManifest(manifestBytes);
    for (const entry of result.manifest.files) {
      const path = join(staged, 'files', entry.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const file = await open(path, 'wx', 0o400);
      const hash = createHash('sha256');
      try {
        let remaining = entry.bytes;
        while (remaining > 0) {
          if (!pending.length && !(await next())) {
            throw new Error('Compute export ended inside a checkpoint file.');
          }
          const part = pending.subarray(0, remaining);
          await file.writeFile(part);
          hash.update(part);
          pending = pending.subarray(part.length);
          remaining -= part.length;
        }
        if (hash.digest('hex') !== entry.sha256) {
          throw new Error('Compute checkpoint bytes differ from the sealed inventory.');
        }
        await file.sync();
      } finally {
        await file.close();
      }
    }
    if (pending.length || (await next()) || (await ended) !== 0) {
      throw new Error('Compute export did not end at its sealed inventory.');
    }
    await writeFile(join(staged, 'manifest.json'), manifestBytes);
    await seal(staged);
    await takeCaptureCustody(root, staged, 0);
    await finish();
    return result;
  } finally {
    child.kill('SIGTERM');
    await ended;
    await chmod(staged, 0o700).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    await rm(staged, { recursive: true, force: true });
  }
};
