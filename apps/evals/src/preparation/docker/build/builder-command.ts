import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { exportOwnedImage } from './export.ts';

const invalid = () => new Error('Unsupported owned Docker build input.');
export const parseOwnedBuildArguments = (args: readonly string[]) => {
  if (args[0] !== 'build' || args.some((value) => value.includes('\0'))) {
    throw invalid();
  }
  const values = new Map<string, string>();
  const buildArgs = new Map<string, string>();
  let quiet = false,
    context = '';
  for (let index = 1; index < args.length; index++) {
    const flag = args[index];
    if (!flag) {
      throw invalid();
    }
    if (flag === '--quiet') {
      if (quiet) {
        throw invalid();
      }
      quiet = true;
    } else if (['--platform', '--tag', '--file', '--build-arg'].includes(flag)) {
      const value = args[++index];
      if (!value || /[\0\r\n]/u.test(value) || value.length > 4096) {
        throw invalid();
      }
      if (flag === '--build-arg') {
        const at = value.indexOf('='),
          key = value.slice(0, at);
        if (
          at < 1 ||
          !['BASE_IMAGE', 'COMMAND', 'PACKAGE', 'VERSION', 'RECORD_CLI'].includes(key) ||
          buildArgs.has(key)
        ) {
          throw invalid();
        }
        buildArgs.set(key, value.slice(at + 1));
      } else {
        if (values.has(flag)) {
          throw invalid();
        }
        values.set(flag, value);
      }
    } else if (!flag.startsWith('-') && index === args.length - 1) {
      context = flag;
    } else {
      throw invalid();
    }
  }
  const platform =
    values.get('--platform') ?? `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
  const tag = values.get('--tag');
  if (
    !context ||
    platform !== `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}` ||
    (tag && !/^[a-z0-9][a-z0-9._:/-]*$/u.test(tag))
  ) {
    throw invalid();
  }
  return { context, platform, tag, file: values.get('--file'), buildArgs, quiet };
};

export const ownedBuildPath = async (
  preparation: PreparationOptions,
  path: string,
  directory: boolean,
) => {
  if (
    resolve(path) !== path ||
    (path !== preparation.directory && !path.startsWith(`${preparation.directory}/`)) ||
    (await realpath(path)) !== path
  ) {
    throw invalid();
  }
  const info = await lstat(path);
  if (
    info.uid !== process.getuid?.() ||
    info.isSymbolicLink() ||
    (directory ? !info.isDirectory() : !info.isFile())
  ) {
    throw invalid();
  }
  return path;
};

export const rewriteOwnedBuildRecipe = async (
  preparation: PreparationOptions,
  parsed: ReturnType<typeof parseOwnedBuildArguments>,
  signal?: AbortSignal,
) => {
  await ownedBuildPath(preparation, parsed.context, true);
  const file = await ownedBuildPath(
    preparation,
    parsed.file ?? join(parsed.context, 'Dockerfile'),
    false,
  );
  if ((await lstat(file)).size > 1024 ** 2) {
    throw invalid();
  }
  const source = await readFile(file, 'utf8');
  if (source.includes('\0') || /^\s*#\s*(?:syntax|escape)\s*=/imu.test(source)) {
    throw invalid();
  }
  const lines = source.split('\n'),
    stages = new Set<string>(),
    globals = new Map<string, string>();
  const contexts: {
    name: string;
    reference: string;
    image_id: string;
    digest: string;
    directory: string;
    bytes: number;
  }[] = [];
  let froms = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const arg = /^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?\s*$/u.exec(line);
    if (arg && froms === 0 && arg[1]) {
      globals.set(arg[1], parsed.buildArgs.get(arg[1]) ?? arg[2] ?? '');
    }
    if (/^\s*FROM\s/iu.test(line)) {
      const match = /^(\s*FROM\s+)([^\s]+)(?:\s+AS\s+([A-Za-z0-9_.-]+))?\s*$/iu.exec(line);
      if (!match?.[1] || !match[2] || ++froms > 32) {
        throw invalid();
      }
      if (match[3] && /^malmbase[0-9]+$/iu.test(match[3])) {
        throw invalid();
      }
      const reference = match[2].replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu,
        (_, braces: string, simple: string) => globals.get(braces || simple) ?? '',
      );
      if (reference.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/u.test(reference)) {
        throw invalid();
      }
      if (reference !== 'scratch' && !stages.has(reference.toLowerCase())) {
        let context = contexts.find((item) => item.reference === reference);
        if (!context) {
          const exported = await exportOwnedImage(preparation, reference, signal);
          if (!exported.directory) {
            throw new Error('OCI layout is required for the build context.');
          }
          context = {
            image_id: exported.image_id,
            digest: exported.digest,
            bytes: exported.bytes,
            directory: exported.directory,
            name: `malmbase${String(contexts.length)}`,
            reference,
          };
          contexts.push(context);
        }
        lines[index] = `${match[1]}${context.name}${match[3] ? ` AS ${match[3]}` : ''}`;
      }
      if (match[3]) {
        stages.add(match[3].toLowerCase());
      }
    }
  }
  for (const line of source.replace(/\\\r?\n/gu, ' ').split('\n')) {
    if (/^\s*(?:COPY|ADD)\s/iu.test(line)) {
      const copy = /\s--from(?:=|\s+)([^\s]+)/iu.exec(line);
      if (copy?.[1] && !stages.has(copy[1].toLowerCase()) && !/^\d+$/u.test(copy[1])) {
        throw invalid();
      }
    }
    if (/^\s*RUN\s+.*--mount=/iu.test(line)) {
      throw invalid();
    }
  }
  if (!froms) {
    throw invalid();
  }
  return { recipe: lines.join('\n'), contexts };
};
