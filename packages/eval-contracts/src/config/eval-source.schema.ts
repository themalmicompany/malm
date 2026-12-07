import { z } from 'zod';
import { sha256Schema } from '../platform/inputs.schema.ts';

// User-authored evaluation inputs; each execution retains the configuration it executed.
export const text = z.string().min(1);
export const executableName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
const remoteUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
}, 'Use an HTTPS URL without embedded credentials, query or fragment.');
const relativePath = text.refine(
  (value) =>
    !/[\\\0\r\n:$*?[\]]/u.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
  'Use a relative file or directory path inside the project, without globs or dot segments.',
);
const exactRelease = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u,
    'Use an exact release version, not a tag or range.',
  );
const goPath = z
  .string()
  .regex(
    /^[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+(?:\/[A-Za-z0-9_~.-]+)+$/u,
    'Use a public Go module/package path without a URL scheme or version suffix.',
  )
  .refine((value) => !value.split('/').some((part) => part === '.' || part === '..'));
const projectIncludes = z
  .array(relativePath)
  .min(1)
  .describe(
    'Explicit files/directories relative to the project root. Directories are recursive; globs and symlinks are not supported. Review selected contents for secrets.',
  );

const executableBuildFields = {
  commands: z.array(z.object({ command: text, args: z.array(z.string()) }).strict()).min(1),
  output: relativePath,
  executable: executableName,
};
const nodeBuildSchema = z
  .object({
    kind: z.literal('node'),
    package_manager: z.enum(['npm', 'pnpm']),
    script: text.optional(),
  })
  .strict();
const pythonBuildSchema = z
  .object({ kind: z.literal('python'), executable: executableName })
  .strict();
const goBuildSchema = z.object({ kind: z.literal('go'), ...executableBuildFields }).strict();
const rustBuildSchema = z.object({ kind: z.literal('rust'), ...executableBuildFields }).strict();
const binaryBuildSchema = z
  .object({ kind: z.literal('binary'), ...executableBuildFields })
  .strict();

export const evalBuildSchema = z.discriminatedUnion('kind', [
  nodeBuildSchema,
  pythonBuildSchema,
  goBuildSchema,
  rustBuildSchema,
  binaryBuildSchema,
]);

export const npmSourceSchema = z
  .object({
    kind: z.literal('npm'),
    package: z
      .string()
      .regex(
        /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u,
        'Use an npm registry package name, not a URL, path or Git specification.',
      )
      .describe('Published npm package name that provides the interface executable.'),
    version: z
      .string()
      .regex(
        /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u,
        'Use an exact npm version such as 1.2.3, not a tag or range.',
      )
      .describe('Exact published npm version, not a tag or range.'),
  })
  .strict();
export const pypiSourceSchema = z
  .object({
    kind: z.literal('pypi'),
    package: z
      .string()
      .regex(
        /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u,
        'Use a PyPI package name, without extras, URLs or version operators.',
      )
      .describe('Package name on PyPI that provides the interface executable.'),
    version: z
      .string()
      .regex(
        /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/u,
        'Use an exact canonical Python version, such as 3.2.4. Ranges and URLs are not supported.',
      )
      .describe('Exact published Python version, not a range or URL.'),
  })
  .strict();
export const goSourceSchema = z
  .object({
    kind: z.literal('go'),
    module: goPath.describe('Go module that owns the command package.'),
    package: goPath.describe(
      'Go command package to install; it must be the module or belong to it.',
    ),
    version: z
      .string()
      .regex(
        /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+incompatible)?$/u,
        'Use an exact Go version such as v1.2.3 or a full pseudo-version.',
      )
      .describe('Exact Go module version, such as v1.2.3 or a full pseudo-version.'),
  })
  .strict();
export const cargoSourceSchema = z
  .object({
    kind: z.literal('cargo'),
    package: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_-]*$/u)
      .describe('Package name published on crates.io.'),
    version: exactRelease.describe('Exact published crate version.'),
  })
  .strict();
export const localSourceSchema = z
  .object({
    kind: z.literal('local'),
    path: text.describe(
      'A raw 64-bit Linux ELF executable for the server platform, as a path relative to eval.json. Scripts, archives and macOS binaries are rejected.',
    ),
  })
  .strict();
export const downloadSourceSchema = z
  .object({
    kind: z.literal('download'),
    url: remoteUrl.describe('HTTPS URL of the executable to download.'),
    sha256: sha256Schema.describe(
      'SHA-256 checksum of the downloaded file. Preparation fails on a mismatch.',
    ),
  })
  .strict();
/** Self-hosted Git source; hosted setup excludes it from the published authoring schema. */
const gitRepositorySourceSchema = z
  .object({
    kind: z.literal('git-repository'),
    url: remoteUrl,
    revision: z
      .string()
      .regex(/^[a-f0-9]{40}$/u, 'Use a full 40-character Git commit ID, not a branch or tag.'),
    directory: relativePath.optional(),
    include: projectIncludes,
    build: evalBuildSchema.optional(),
  })
  .strict();

export const evalSourceSchema = z.discriminatedUnion('kind', [
  npmSourceSchema,
  pypiSourceSchema,
  goSourceSchema,
  cargoSourceSchema,
  localSourceSchema,
  downloadSourceSchema,
  gitRepositorySourceSchema,
]);

export type EvalSource = z.infer<typeof evalSourceSchema>;
export type EvalBuild = z.infer<typeof evalBuildSchema>;
