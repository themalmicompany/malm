import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isJsonObject, parseJson } from '@malm/contracts';
import { acquireMutationLock } from '../lock.ts';
import {
  containedPath,
  hashSkillDirectory,
  manifestFilename,
  ownsManifest,
  parseManifest,
  readManagedManifest,
  SkillInstallerError,
  type BundledSuite,
  type ManagedManifest,
} from '../../manifest.ts';
import { pathExists } from '../../../../files.ts';
import type { SkillDestination } from '../../targets.ts';
import type { transactionRecordSchema } from './synchronize-root.schema.ts';
import type { z } from 'zod';

type TransactionRecord = z.infer<typeof transactionRecordSchema>;

async function removeEmptySkillDirectories(root: string, suite: BundledSuite): Promise<void> {
  for (const name of Object.keys(suite.skills)) {
    const path = containedPath(root, name);
    if (!(await pathExists(path))) {
      continue;
    }
    const info = await lstat(path);
    if (
      info.isDirectory() &&
      !info.isSymbolicLink() &&
      (await readdir(path, { recursive: true, withFileTypes: true })).every((entry) =>
        entry.isDirectory(),
      )
    ) {
      await rm(path, { recursive: true });
    }
  }
}

function newManifest(suite: BundledSuite): ManagedManifest {
  return {
    schema_version: '1.0.0',
    package: suite.packageName,
    binary: suite.binary,
    version: suite.version,
    skills: suite.skills,
  };
}

function manifestsMatch(left: ManagedManifest | undefined, right: ManagedManifest): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

async function writeManifest(path: string, manifest: ManagedManifest): Promise<void> {
  await writeFile(path, `${JSON.stringify(manifest, undefined, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

async function restoreTransaction(
  root: string,
  backup: string,
  record: TransactionRecord,
): Promise<void> {
  for (const name of Object.keys(record.new_manifest.skills)) {
    const wasPreviouslyManaged = record.old_manifest?.skills[name] !== undefined;
    const saved = containedPath(backup, name);
    if (!wasPreviouslyManaged || (await pathExists(saved))) {
      await rm(containedPath(root, name), { recursive: true, force: true });
    }
  }
  if (record.old_manifest) {
    for (const name of Object.keys(record.old_manifest.skills)) {
      const saved = containedPath(backup, name);
      if (await pathExists(saved)) {
        await rename(saved, containedPath(root, name));
      }
    }
    await writeManifest(
      containedPath(root, manifestFilename(record.old_manifest.binary)),
      record.old_manifest,
    );
  } else {
    await rm(containedPath(root, manifestFilename(record.new_manifest.binary)), { force: true });
  }
  await rm(backup, { recursive: true, force: true });
}

async function recoverStaleState(
  root: string,
  binary: string,
  entries: readonly string[],
): Promise<void> {
  for (const name of entries.filter((entry) => entry.startsWith(`.${binary}-stage-`))) {
    await rm(containedPath(root, name), { recursive: true, force: true });
  }
  for (const name of entries.filter((entry) => entry.startsWith(`.${binary}-backup-`))) {
    const backup = containedPath(root, name);
    try {
      const value = parseJson(await readFile(containedPath(backup, 'transaction.json'), 'utf8'));
      if (!isJsonObject(value)) {
        throw new Error();
      }
      const record: TransactionRecord = {
        old_manifest:
          value['old_manifest'] === null ? null : parseManifest(value['old_manifest'], binary),
        new_manifest: parseManifest(value['new_manifest'], binary),
      };
      const current = await readManagedManifest(root, binary);
      if (manifestsMatch(current, record.new_manifest)) {
        await rm(backup, { recursive: true, force: true });
      } else {
        await restoreTransaction(root, backup, record);
      }
    } catch (error) {
      if (error instanceof SkillInstallerError) {
        throw error;
      }
      const backupEntries = await readdir(backup).catch(() => []);
      if (backupEntries.every((entry) => entry === 'transaction.json')) {
        await rm(backup, { recursive: true, force: true });
        continue;
      }
      throw new SkillInstallerError(
        'SKILL_INSTALLATION_FAILED',
        'A previous Skill installation cannot be recovered safely',
        'Inspect the CLI-owned staging files before retrying setup.',
      );
    }
  }
}

async function assertOwnedOrAbsent(
  root: string,
  suite: BundledSuite,
  previous: ManagedManifest | undefined,
): Promise<void> {
  if (previous && !ownsManifest(suite, previous)) {
    throw new SkillInstallerError(
      'SKILL_CONFLICT',
      'The destination is managed by another CLI package',
      'Choose another destination or remove the conflicting installation.',
    );
  }
  for (const name of Object.keys(previous?.skills ?? {})) {
    const path = containedPath(root, name);
    if (!(await pathExists(path))) {
      continue;
    }
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new SkillInstallerError(
        'SKILL_PATH_UNSAFE',
        'A managed Skill destination is not a regular directory',
        'Remove the unsafe destination and retry setup.',
      );
    }
  }
  for (const name of Object.keys(suite.skills)) {
    const path = containedPath(root, name);
    if ((await pathExists(path)) && !previous?.skills[name]) {
      throw new SkillInstallerError(
        'SKILL_CONFLICT',
        'A same-named unmanaged Skill already exists',
        'Choose another destination or remove the conflicting Skill.',
      );
    }
  }
}

export async function synchronizeRoot(
  suite: BundledSuite,
  destination: SkillDestination,
): Promise<void> {
  const lock = await acquireMutationLock(destination.root, suite.binary);
  try {
    await recoverStaleState(destination.root, suite.binary, lock.staleEntries);
    await removeEmptySkillDirectories(destination.root, suite);
    const previous = await readManagedManifest(destination.root, suite.binary);
    await assertOwnedOrAbsent(destination.root, suite, previous);

    const transactionId = randomUUID();
    const stage = containedPath(destination.root, `.${suite.binary}-stage-${transactionId}`);
    const backup = containedPath(destination.root, `.${suite.binary}-backup-${transactionId}`);
    const next = newManifest(suite);
    await mkdir(stage);
    for (const [name, expectedHash] of Object.entries(suite.skills)) {
      const target = containedPath(stage, name);
      await cp(containedPath(suite.sourceRoot, name), target, {
        recursive: true,
        errorOnExist: true,
      });
      if ((await hashSkillDirectory(target)) !== expectedHash) {
        throw new SkillInstallerError(
          'SKILL_INSTALLATION_FAILED',
          'A staged Skill did not match the bundled package',
          'Reinstall the CLI package and retry setup.',
        );
      }
    }
    await writeManifest(containedPath(stage, manifestFilename(suite.binary)), next);
    await mkdir(backup);
    const transaction: TransactionRecord = { old_manifest: previous ?? null, new_manifest: next };
    await writeFile(
      containedPath(backup, 'transaction.json'),
      `${JSON.stringify(transaction)}\n`,
      'utf8',
    );

    try {
      for (const name of Object.keys(previous?.skills ?? {})) {
        const current = containedPath(destination.root, name);
        if (await pathExists(current)) {
          await rename(current, containedPath(backup, name));
        }
      }
      for (const name of Object.keys(suite.skills)) {
        await rename(containedPath(stage, name), containedPath(destination.root, name));
      }
      await rename(
        containedPath(stage, manifestFilename(suite.binary)),
        containedPath(destination.root, manifestFilename(suite.binary)),
      );
    } catch (error) {
      await restoreTransaction(destination.root, backup, transaction);
      throw error;
    }
    await rm(stage, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  } finally {
    await lock.release();
  }
}
