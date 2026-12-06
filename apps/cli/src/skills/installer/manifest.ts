import { createHash } from 'node:crypto';
import { access, lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { parseJson } from '@malm/contracts';
import type { RuntimeValue } from '@malm/contracts';
import { managedManifestSchema } from './manifest.schema.ts';
import type {
  bundledSuiteSchema,
  installedSkillInspectionSchema,
  installerErrorCodeSchema,
} from './manifest.schema.ts';
import type { z } from 'zod';
import { errorCode } from '@malm/os-compat';

export type InstallerErrorCode = z.infer<typeof installerErrorCodeSchema>;

export class SkillInstallerError extends Error {
  constructor(
    readonly code: InstallerErrorCode,
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'SkillInstallerError';
  }
}

export type ManagedManifest = z.infer<typeof managedManifestSchema>;

export type BundledSuite = z.infer<typeof bundledSuiteSchema>;

/** Recognize explicitly supported package renames without taking over other Skills. */
export function ownsManifest(suite: BundledSuite, manifest: ManagedManifest): boolean {
  return (
    manifest.binary === suite.binary &&
    (manifest.package === suite.packageName ||
      suite.previousPackageNames?.includes(manifest.package) === true)
  );
}

export type InstalledSkillInspection = z.infer<typeof installedSkillInspectionSchema>;

const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const safeFileName = (value: string) =>
  Boolean(value) &&
  value !== '.' &&
  value !== '..' &&
  !value.includes('/') &&
  !value.includes('\\') &&
  !value.includes('\0') &&
  basename(value) === value;

export function validateIdentity(packageName: string, binary: string, version: string): void {
  if (!packageName || !safeFileName(binary) || !version) {
    throw new SkillInstallerError(
      'SKILL_PATH_UNSAFE',
      'Skill package identity is invalid',
      'Reinstall or regenerate the CLI package.',
    );
  }
}

export function validateSkillName(name: string): void {
  if (!skillNamePattern.test(name) || basename(name) !== name) {
    throw new SkillInstallerError(
      'SKILL_PATH_UNSAFE',
      'Skill name is invalid',
      'Use a lowercase Agent Skill name containing letters, numbers and hyphens.',
    );
  }
}

export function manifestFilename(binary: string): string {
  if (!safeFileName(binary)) {
    throw new SkillInstallerError(
      'SKILL_PATH_UNSAFE',
      'CLI binary name is invalid',
      'Reinstall or regenerate the CLI package.',
    );
  }
  return `.${binary}-managed.json`;
}

export function containedPath(root: string, ...parts: string[]): string {
  const resolvedRoot = resolve(root);
  const target = resolve(resolvedRoot, ...parts);
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${sep}`)) {
    throw new SkillInstallerError(
      'SKILL_PATH_UNSAFE',
      'Skill path escapes the selected destination',
      'Choose a safe project directory and retry setup.',
    );
  }
  return target;
}

async function hashDirectory(root: string, current = root, hash = createHash('sha256')) {
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const path = join(current, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      throw new SkillInstallerError(
        'SKILL_PATH_UNSAFE',
        'Skill directories cannot contain symbolic links',
        'Replace the symbolic link with regular files and retry.',
      );
    }
    const name = relative(root, path).split(sep).join('/');
    if (info.isDirectory()) {
      await hashDirectory(root, path, hash);
    } else if (info.isFile()) {
      hash
        .update(name)
        .update('\0')
        .update(await readFile(path))
        .update('\0');
    } else {
      throw new SkillInstallerError(
        'SKILL_PATH_UNSAFE',
        'Skill directories may contain only regular files and directories',
        'Remove unsupported filesystem entries and retry.',
      );
    }
  }
  return hash;
}

export async function hashSkillDirectory(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new SkillInstallerError(
      'SKILL_PATH_UNSAFE',
      'Skill must be a regular directory',
      'Replace the Skill with a regular directory and retry.',
    );
  }
  return `sha256:${(await hashDirectory(path)).digest('hex')}`;
}

export async function inspectBundledSuite(input: {
  sourceRoot: string;
  packageName: string;
  previousPackageNames?: string[];
  binary: string;
  version: string;
}): Promise<BundledSuite> {
  validateIdentity(input.packageName, input.binary, input.version);
  const entries = await readdir(input.sourceRoot, { withFileTypes: true });
  const skills: Record<string, string> = {};
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    validateSkillName(entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new SkillInstallerError(
        'SKILL_PATH_UNSAFE',
        'Bundled Skills must be regular directories',
        'Rebuild the CLI package with regular Skill directories.',
      );
    }
    const skillRoot = containedPath(input.sourceRoot, entry.name);
    try {
      await access(containedPath(skillRoot, 'SKILL.md'));
    } catch {
      throw new SkillInstallerError(
        'SKILL_INSTALLATION_FAILED',
        'A bundled Skill is missing SKILL.md',
        'Rebuild the CLI package with complete Agent Skill directories.',
      );
    }
    skills[entry.name] = await hashSkillDirectory(skillRoot);
  }
  if (Object.keys(skills).length === 0) {
    throw new SkillInstallerError(
      'SKILL_INSTALLATION_FAILED',
      'The CLI package contains no Skills',
      'Reinstall or regenerate the CLI package.',
    );
  }
  return { ...input, skills };
}

export function parseManifest(value: RuntimeValue, expectedBinary?: string): ManagedManifest {
  const parsed = managedManifestSchema.safeParse(value);
  if (!parsed.success) {
    throw new SkillInstallerError(
      'SKILL_CONFLICT',
      'The managed Skill manifest is invalid',
      'Inspect or remove the invalid manifest before retrying setup.',
    );
  }
  const manifest = parsed.data;
  validateIdentity(manifest.package, manifest.binary, manifest.version);
  if (expectedBinary && manifest.binary !== expectedBinary) {
    throw new SkillInstallerError(
      'SKILL_CONFLICT',
      'The managed Skill manifest belongs to another CLI',
      'Choose another destination or remove the conflicting installation.',
    );
  }
  const skills: Record<string, string> = {};
  for (const [name, hash] of Object.entries(manifest.skills)) {
    validateSkillName(name);
    skills[name] = hash;
  }
  return {
    schema_version: '1.0.0',
    package: manifest.package,
    binary: manifest.binary,
    version: manifest.version,
    skills,
  };
}

export async function readManagedManifest(
  root: string,
  binary: string,
): Promise<ManagedManifest | undefined> {
  const path = containedPath(root, manifestFilename(binary));
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error('unsafe manifest');
    }
    return parseManifest(parseJson(await readFile(path, 'utf8')), binary);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    if (error instanceof SkillInstallerError) {
      throw error;
    }
    throw new SkillInstallerError(
      'SKILL_CONFLICT',
      'The managed Skill manifest cannot be read safely',
      'Inspect or remove the invalid manifest before retrying setup.',
    );
  }
}

export async function inspectInstalledSkill(
  root: string,
  name: string,
  expectedHash: string,
  manifest?: ManagedManifest,
): Promise<InstalledSkillInspection> {
  const path = containedPath(root, name);
  try {
    const actualHash = await hashSkillDirectory(path);
    const recordedHash = manifest?.skills[name];
    if (!recordedHash) {
      return { name, state: 'unmanaged', expectedHash, actualHash };
    }
    if (actualHash !== recordedHash) {
      return { name, state: 'managed_modified', expectedHash, actualHash };
    }
    if (actualHash !== expectedHash) {
      return { name, state: 'outdated', expectedHash, actualHash };
    }
    return { name, state: 'installed', expectedHash, actualHash };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { name, state: 'missing', expectedHash };
    }
    throw error;
  }
}
