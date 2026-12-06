import { canonicalJson, toJsonValue } from '@malm/contracts';
import { type EvalConfig, type PreparedEvalCandidate } from '@malm/eval-contracts';

import { resolveEvaluationEnvironment, loadEvaluationEnvironment } from '../credentials.ts';
import { createPreparationDirectory, savePreparedEvalCandidate } from '../storage/preparations.ts';
import { withPreparationDocker } from './docker/context.ts';
import { deferPodMcpDiscovery, inspectHttpMcp } from './interfaces/mcp.ts';
import { preparationPodRunner } from './pod-mode.ts';
import { prepareNpmPackage } from './sources/npm/npm-package.ts';
import { preparePythonPackage } from './sources/python-package.ts';
import { prepareGoPackage } from './sources/go/go-package.ts';
import { prepareRustCrate } from './sources/rust/rust-crate.ts';
import { prepareGitRepository } from './sources/git-repository.ts';
import { prepareNativeExecutable } from './sources/native-executable/prepare-native-executable.ts';
import { ensureRuntimeImage } from './runtime/build-image.ts';
import { checkCliReadiness } from './interfaces/check-cli-readiness.ts';
import { checkShellPath, preserveShellPath } from './runtime/preserve-shell-path.ts';
import { preparationOptionsSchema } from './prepare.schema.ts';
import type { PreparationProgress, PreparationOptions } from './prepare.schema.ts';
import { prepareReviewRuntime } from '../execution/review/runtime/prepare-runtime.ts';
import { prepareCliRecorderRuntime } from './runtime/cli-recorder.ts';
import { retainPreparedImage } from './docker/build/export.ts';

export type { PreparationProgress } from './prepare.schema.ts';

export const prepareEvaluation = async (
  evaluationDirectory: string,
  config: EvalConfig,
  onProgress?: PreparationProgress,
  environment: NodeJS.ProcessEnv = process.env,
  options?: PreparationOptions,
  protectedAddresses: readonly string[] = [],
  imageExport?: 'oci_v1',
): Promise<PreparedEvalCandidate> => {
  const scoped = options ? preparationOptionsSchema.parse(options) : undefined;
  if (scoped && scoped.owner.config_sha256 !== canonicalJson(toJsonValue(config)).hash) {
    throw new Error('Scoped preparation configuration changed.');
  }
  const loaded = await loadEvaluationEnvironment(evaluationDirectory, environment);
  environment = loaded.values;
  onProgress?.('starting');
  const preparationDirectory = await createPreparationDirectory(config.evaluation_id, scoped);
  return withPreparationDocker(scoped, async () => {
    const saveCandidate = async (candidate: PreparedEvalCandidate) => {
      if (imageExport) {
        if (!scoped) {
          throw new Error('Portable image export requires bounded preparation ownership.');
        }
        await retainPreparedImage(scoped, candidate);
      }
      await savePreparedEvalCandidate(config.evaluation_id, candidate, scoped);
    };
    if (scoped && config.scenarios.some((scenario) => scenario.expectations?.length)) {
      for (const reviewer of new Map(config.agents.map((agent) => [agent.kind, agent])).values()) {
        await prepareReviewRuntime(reviewer);
      }
    }
    if (config.interface.kind === 'mcp-http') {
      const { auth, server_name: name, url } = config.interface;
      const connected = Object.values(config.env ?? {}).some(
        (value) => value.kind === 'connection',
      );
      const deferral = connected
        ? { kind: 'mcp' as const, tools: [], discovery: 'deferred' as const }
        : auth && preparationPodRunner() === 'pod'
          ? deferPodMcpDiscovery()
          : undefined;
      const credentialName = auth?.key_env;
      const credentialValue =
        credentialName && !deferral
          ? resolveEvaluationEnvironment(config, [credentialName], environment)[credentialName]
          : undefined;
      onProgress?.('building-image');
      const runtime = await ensureRuntimeImage(config, preparationDirectory);
      const inspection =
        deferral ??
        (await inspectHttpMcp({
          runtime,
          url,
          ...(auth && credentialValue
            ? { auth: { header: auth.header, value: `${auth.prefix ?? ''}${credentialValue}` } }
            : {}),
        }));
      const candidate: PreparedEvalCandidate = {
        kind: 'mcp-http',
        runtime,
        identity: { name },
        inspection: Array.isArray(inspection) ? { kind: 'mcp', tools: inspection } : inspection,
        name,
        url,
        ...(auth ? { auth } : {}),
      };
      await saveCandidate(candidate);
      onProgress?.('completed');
      return candidate;
    }
    onProgress?.('building-image');
    let candidate: PreparedEvalCandidate;
    switch (config.source?.kind) {
      case 'git-repository':
        candidate = await prepareGitRepository({ config, preparationDirectory, environment });
        break;
      case 'go':
        candidate = await prepareGoPackage({ config, preparationDirectory, environment });
        break;
      case 'cargo':
        candidate = await prepareRustCrate({ config, preparationDirectory, environment });
        break;
      case 'local':
      case 'download':
        candidate = await prepareNativeExecutable({
          evaluationDirectory,
          environment,
          config,
          preparationDirectory,
          protectedAddresses,
        });
        break;
      case 'pypi':
        candidate = await preparePythonPackage({ config, preparationDirectory, environment });
        break;
      case 'npm':
        candidate = await prepareNpmPackage({ config, preparationDirectory, environment });
        break;
      case undefined:
        throw new Error(
          'CLI and stdio MCP require a source. Set source in eval.json and retry setup.',
        );
    }
    if (candidate.kind !== 'mcp-http' && candidate.kind !== 'plugin') {
      const nativeCli =
        candidate.kind === 'cli' &&
        (config.source.kind === 'local' || config.source.kind === 'download');
      const preparedPath = nativeCli || config.source.kind === 'npm';
      candidate.runtime = await (preparedPath
        ? checkShellPath(candidate.runtime, candidate.command)
        : preserveShellPath(candidate.runtime, preparationDirectory, candidate.command));
    }
    if (config.interface.kind === 'cli' && config.interface.readiness_args) {
      await checkCliReadiness(candidate, config.interface.readiness_args);
    }
    candidate = await prepareCliRecorderRuntime(config, candidate, preparationDirectory);
    await saveCandidate(candidate);
    onProgress?.('completed');
    return candidate;
  });
};
