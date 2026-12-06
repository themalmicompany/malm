import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Schema } from '@malm/eval-contracts';
import type { EvalConfig, EvalSource } from '@malm/eval-contracts';
import { ensureRuntimeImage } from '../../runtime/build-image.ts';
import {
  buildSourceImage,
  buildToolchains,
  mcpReadinessRecipe,
} from '../../runtime/build-source-image.ts';
import {
  candidateCommand,
  inspectBuiltCandidate,
} from '../../interfaces/inspect-built-candidate.ts';

import { executePreparationDocker as execute } from '../../docker/runner.ts';

export const goPackageRecipe = (
  source: Extract<EvalSource, { kind: 'go' }>,
  command: string,
  baseStage: string,
) => {
  const binary = `/candidate/${command}`;
  return `FROM ${buildToolchains.go} AS build
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOBIN=/candidate GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org
RUN ${JSON.stringify(['go', 'install', `${source.package}@${source.version}`])}
RUN ${JSON.stringify(['test', '-x', binary])}
RUN go version -m ${binary} > /go-build.txt
FROM ${baseStage}
USER root
RUN ! command -v ${command}
COPY --from=build ${binary} /opt/malm/candidate-bin/${command}
COPY --from=build /go-build.txt /opt/malm/go-build.txt
ENV PATH="/opt/malm/candidate-bin:$PATH"
${mcpReadinessRecipe}`;
};

export const prepareGoPackage = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  preparationDirectory: string;
}) => {
  const { config, preparationDirectory: directory } = input;
  const source = config.source;
  if (source?.kind !== 'go') {
    throw new Error('Expected a Go package source.');
  }
  if (source.package !== source.module && !source.package.startsWith(`${source.module}/`)) {
    throw new Error(
      'source.package must belong to source.module. Select the command package inside the pinned module and retry setup.',
    );
  }
  const command = candidateCommand(config);
  const base = await ensureRuntimeImage(config, directory);
  const recipe = goPackageRecipe(source, command, base.image);
  const runtime = await buildSourceImage({ directory, base, recipe });
  const report = await execute([
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'cat',
    runtime.image_id,
    '/opt/malm/go-build.txt',
  ]);
  await writeFile(join(directory, 'go-build.txt'), report.stdout, { mode: 0o600 });
  if (!report.stdout.includes(`\tmod\t${source.module}\t${source.version}\t`)) {
    throw new Error(
      `The compiled Go executable does not identify ${source.module}@${source.version}. Read ${join(directory, 'go-build.txt')} and correct source.module/version. No candidate was saved.`,
    );
  }
  const checksum = await execute([
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'sha256sum',
    runtime.image_id,
    `/opt/malm/candidate-bin/${command}`,
  ]);
  return inspectBuiltCandidate({
    ...(input.environment ? { environment: input.environment } : {}),
    config,
    runtime,
    identity: {
      name: source.package,
      version: source.version,
      sha256: sha256Schema.parse(checksum.stdout.split(' ')[0]),
    },
  });
};
