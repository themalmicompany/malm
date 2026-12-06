import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Schema } from '@malm/eval-contracts';
import { rustInstallationSchema } from './rust-crate.schema.ts';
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

export const rustCrateRecipe = (
  source: Extract<EvalSource, { kind: 'cargo' }>,
  command: string,
  baseStage: string,
) => {
  const binary = `/opt/malm/candidate-bin/${command}`;
  return `FROM ${buildToolchains.rust} AS build
RUN curl --fail --location --proto '=https' --proto-redir '=https' https://static.crates.io/crates/${source.package}/${source.package}-${source.version}.crate --output /package.crate
RUN mkdir /source /reports && tar -xzf /package.crate -C /source && cp /source/${source.package}-${source.version}/Cargo.lock /reports/Cargo.lock
RUN ${JSON.stringify(['cargo', 'install', '--locked', '--version', `=${source.version}`, '--bin', command, '--root', '/candidate', source.package])}
RUN cmp /package.crate /usr/local/cargo/registry/cache/*/${source.package}-${source.version}.crate
RUN rustc --version > /reports/toolchain.txt && cp /candidate/.crates2.json /reports/install.json && sha256sum /package.crate > /reports/source-sha256.txt
FROM ${baseStage}
USER root
RUN ! command -v ${command}
COPY --from=build /candidate/bin/${command} ${binary}
COPY --from=build /reports/ /opt/malm/rust-build/
COPY --from=build /package.crate /opt/malm/rust-build/package.crate
RUN ldd ${binary} > /tmp/candidate-libraries.txt 2>&1; ! grep -q 'not found' /tmp/candidate-libraries.txt
ENV PATH="/opt/malm/candidate-bin:$PATH"
${mcpReadinessRecipe}`;
};

export const prepareRustCrate = async (input: {
  config: EvalConfig;
  environment?: NodeJS.ProcessEnv;
  preparationDirectory: string;
}) => {
  const { config, preparationDirectory: directory } = input;
  const source = config.source;
  if (source?.kind !== 'cargo') {
    throw new Error('Expected a Rust crate source.');
  }
  const command = candidateCommand(config);
  const base = await ensureRuntimeImage(config, directory);
  const recipe = rustCrateRecipe(source, command, base.image);
  const binary = `/opt/malm/candidate-bin/${command}`;
  const runtime = await buildSourceImage({ directory, base, recipe });
  const report = await execute([
    'run',
    '--rm',
    '--network',
    'none',
    '--entrypoint',
    'cat',
    runtime.image_id,
    '/opt/malm/rust-build/install.json',
  ]);
  await writeFile(join(directory, 'rust-install.json'), report.stdout, { mode: 0o600 });
  const installation = rustInstallationSchema.parse(JSON.parse(report.stdout));
  if (
    !Object.keys(installation.installs).some((name) =>
      name.startsWith(`${source.package} ${source.version} (`),
    )
  ) {
    throw new Error(
      `Installed crate metadata does not match ${source.package}@${source.version}. Read ${join(directory, 'rust-install.json')} before retrying setup.`,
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
    binary,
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
