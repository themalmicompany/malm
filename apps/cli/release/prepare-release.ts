import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import type { z } from 'zod';

import {
  cliVersionEnvelopeSchema,
  packageJsonSchema,
  packedTarballsSchema,
  releaseContractSchema,
  releasePackageSchema,
  releaseResultSchema,
  validatedReleasePackageSchema,
} from './release.schema.ts';
import { serverImagesSchema, type ServerImages } from '../src/server/server-images.schema.ts';
import { assertReleaseTarball } from './tarball-files.ts';

const exec = promisify(execFile);

export const releaseTagForVersion = (version: string): string => {
  return `v${version}`;
};

export const validateReleaseContract = (
  value: object | null | undefined,
  packageJson: z.infer<typeof packageJsonSchema>,
): z.infer<typeof validatedReleasePackageSchema> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Release contract must be an object');
  }
  const packageConfig = releaseContractSchema.parse(value).package;
  if (!packageConfig || typeof packageConfig !== 'object' || Array.isArray(packageConfig)) {
    throw new TypeError('Release contract must define package');
  }
  const releasePackage = releasePackageSchema.parse(packageConfig);
  if (typeof releasePackage.name !== 'string' || typeof releasePackage.directory !== 'string') {
    throw new TypeError('Release contract package must define name and directory');
  }
  if (releasePackage.name !== packageJson.name) {
    throw new Error(
      `Release contract package name ${releasePackage.name} does not match package.json`,
    );
  }
  if (typeof packageJson.version !== 'string' || packageJson.version.length === 0) {
    throw new Error('package.json must define a version');
  }
  return validatedReleasePackageSchema.parse(releasePackage);
};

/** The manifest the CLI bundles must be well-formed and belong to this release. */
export const checkServerImages = (
  value: unknown,
  version: string,
  commit: string | undefined,
): ServerImages => {
  const manifest = serverImagesSchema.parse(value);
  if (manifest.version !== version) {
    throw new Error(`server-images.json is for ${manifest.version}; expected ${version}`);
  }
  if (commit !== undefined && manifest.commit !== commit) {
    throw new Error(`server-images.json is for commit ${manifest.commit}; expected ${commit}`);
  }
  return manifest;
};

const sha256 = async (path: string): Promise<string> => {
  const digest = createHash('sha256');
  digest.update(await readFile(path));
  return digest.digest('hex');
};

const runRelease = async ({
  contractPath,
  outputDirectory,
  serverImagesPath,
  commit,
  tag,
}: {
  contractPath: string;
  outputDirectory: string;
  serverImagesPath: string;
  commit: string | undefined;
  tag: string | undefined;
}): Promise<z.infer<typeof releaseResultSchema>> => {
  const root = process.cwd();
  const contract = releaseContractSchema.parse(JSON.parse(await readFile(contractPath, 'utf8')));
  const packageConfig = releasePackageSchema.parse(contract.package);
  const packageDirectory = resolve(root, packageConfig.directory ?? '');
  const packageJsonPath = join(packageDirectory, 'package.json');
  const packageJson = packageJsonSchema.parse(JSON.parse(await readFile(packageJsonPath, 'utf8')));
  const releasePackage = validateReleaseContract(contract, packageJson);
  const expectedTag = releaseTagForVersion(packageJson.version ?? '');
  if (tag !== undefined && tag !== expectedTag) {
    throw new Error(`Tag ${tag} does not match package version; expected ${expectedTag}`);
  }

  checkServerImages(
    JSON.parse(await readFile(serverImagesPath, 'utf8')),
    packageJson.version ?? '',
    commit,
  );

  await mkdir(outputDirectory, { recursive: true });
  await rm(outputDirectory, { recursive: true, force: true });
  await mkdir(outputDirectory, { recursive: true });
  await exec('pnpm', ['--filter', `${releasePackage.name}...`, 'build'], { cwd: root });
  // Build the workspace first: a clean checkout has no dependency dist output.
  const { hostedEvalConfigSchema } = await import('@malm/eval-contracts');
  // `files` in package.json ships this copy; it is gitignored.
  const bundledServerImages = join(packageDirectory, 'server-images.json');
  await copyFile(serverImagesPath, bundledServerImages);
  const { stdout } = await exec(
    'npm',
    ['pack', '--json', '--ignore-scripts', '--pack-destination', outputDirectory],
    { cwd: packageDirectory },
  ).finally(async () => {
    await rm(bundledServerImages, { force: true });
  });
  await copyFile(serverImagesPath, join(outputDirectory, 'server-images.json'));
  const packed = packedTarballsSchema.safeParse(JSON.parse(stdout));
  if (!packed.success) {
    throw new Error('npm pack did not produce exactly one tarball');
  }
  const [packedTarball] = packed.data;
  if (!packedTarball || packed.data.length !== 1) {
    throw new Error('npm pack did not produce exactly one tarball');
  }
  const tarball = resolve(outputDirectory, packedTarball.filename);
  const tarballs = (await readdir(outputDirectory)).filter((entry) => entry.endsWith('.tgz'));
  if (tarballs.length !== 1 || tarballs[0] !== packedTarball.filename) {
    throw new Error('Release output must contain exactly one tarball');
  }
  const { stdout: tarballEntries } = await exec('tar', ['-tzf', tarball]);
  assertReleaseTarball(tarballEntries.split('\n').filter((entry) => entry.length > 0));

  const verificationDirectory = join(outputDirectory, '.verification');
  try {
    await mkdir(verificationDirectory, { recursive: true });
    await exec(
      'npm',
      ['install', '--prefix', verificationDirectory, '--no-package-lock', tarball],
      {
        cwd: verificationDirectory,
      },
    );
    const binary = join(verificationDirectory, 'node_modules', '.bin', 'malm');
    const { stdout: versionOutput } = await exec(binary, ['--version'], { cwd: root });
    // Without a TTY the CLI emits its JSON envelope, which carries the version
    // under `version`; interactive terminals print the bare version.
    const expectedVersion = packageJson.version ?? '';
    const reportedVersion = (() => {
      const text = versionOutput.trim();
      try {
        const envelope = cliVersionEnvelopeSchema.safeParse(JSON.parse(text));
        if (envelope.success && envelope.data.data?.version !== undefined) {
          return envelope.data.data.version;
        }
      } catch {
        // Not JSON; fall through to the bare version.
      }
      return text;
    })();
    if (reportedVersion !== expectedVersion) {
      throw new Error(
        `Installed CLI reports version ${reportedVersion}; expected ${expectedVersion}`,
      );
    }
    await exec(binary, ['--help'], { cwd: root });
    const evaluation = join(verificationDirectory, '.malm/evaluations/release-check');
    await mkdir(evaluation, { recursive: true });
    await writeFile(
      join(evaluation, 'eval.json'),
      JSON.stringify({
        name: 'Release check',
        evaluation_id: 'api-key-release-check',
        company: {
          id: 'example',
          name: 'Example',
          logo_url: 'https://example.invalid/logo.svg',
          product: { id: 'example', name: 'Example' },
        },
        interface: {
          kind: 'mcp-http',
          server_name: 'example',
          url: 'https://example.invalid/mcp',
        },
        env: {
          RELEASE_CLAUDE_KEY: { kind: 'env', from_env: 'MALM_RELEASE_CLAUDE_KEY' },
          RELEASE_CODEX_KEY: { kind: 'env', from_env: 'MALM_RELEASE_CODEX_KEY' },
          RELEASE_DEEPSEEK_KEY: { kind: 'env', from_env: 'MALM_RELEASE_DEEPSEEK_KEY' },
        },
        agents: [
          {
            kind: 'claude',
            model: 'claude-haiku-4-5-20251001',
            auth: { kind: 'api-key', key_env: 'RELEASE_CLAUDE_KEY' },
          },
          {
            kind: 'codex',
            model: 'gpt-6-luna',
            auth: { kind: 'api-key', key_env: 'RELEASE_CODEX_KEY' },
          },
          {
            kind: 'opencode',
            model: 'deepseek/deepseek-flash',
            auth: { kind: 'api-key', key_env: 'RELEASE_DEEPSEEK_KEY' },
          },
        ],
        settings: { repetitions: 1, concurrency: 1 },
        scenarios: [
          {
            id: 'read',
            prompt: 'Read the example status.',
            requirements: [
              { id: 'read', kind: 'mcp', match: { tool: 'status' }, expect: { success: true } },
            ],
          },
        ],
      }),
    );
    hostedEvalConfigSchema.parse(JSON.parse(await readFile(join(evaluation, 'eval.json'), 'utf8')));
    await exec(binary, ['--json', 'eval', 'setup', '--help'], {
      cwd: verificationDirectory,
    });

    const digest = await sha256(tarball);
    await writeFile(`${tarball}.sha256`, `${digest}  ${packedTarball.filename}\n`);
    await writeFile(
      join(outputDirectory, 'release.json'),
      `${JSON.stringify(
        {
          package: releasePackage.name,
          version: packageJson.version ?? '',
          tag: expectedTag,
          tarball: packedTarball.filename,
          sha256: digest,
        },
        null,
        2,
      )}\n`,
    );
    return releaseResultSchema.parse({
      package: releasePackage.name,
      version: packageJson.version ?? '',
      tarball,
      sha256: digest,
    });
  } finally {
    await rm(verificationDirectory, { recursive: true, force: true });
  }
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const get = (name: string, fallback: string | undefined): string | undefined => {
    const index = args.indexOf(name);
    return index === -1 ? fallback : args[index + 1];
  };
  const contractPath = resolve(get('--contract', '.github/release-contract.json') ?? '');
  const outputDirectory = resolve(get('--output-dir', join('dist', 'release')) ?? '');
  const tag = get('--tag', process.env['GITHUB_REF_NAME']);
  const serverImagesPath = get('--server-images', undefined);
  if (serverImagesPath === undefined) {
    throw new Error('Pass --server-images <path to server-images.json>.');
  }
  const result = await runRelease({
    contractPath,
    outputDirectory,
    serverImagesPath: resolve(serverImagesPath),
    commit: get('--commit', undefined),
    tag,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
};

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  await main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
