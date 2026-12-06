import { lstat, readlink, rm, symlink } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import {
  CompatibilitySkillError,
  type CompatibilityLinkAction,
  type CompatibilityPlan,
} from './installation-types.ts';
import { acquireMutationLock } from './lock.ts';
import {
  containedPath,
  hashSkillDirectory,
  manifestFilename,
  ownsManifest,
  readManagedManifest,
  SkillInstallerError,
  type BundledSuite,
} from '../manifest.ts';
import { pathExists } from '../../../files.ts';
import type { CompatibilityDestination, SkillDestination } from '../targets.ts';

function destinationForPlan(plan: CompatibilityPlan): SkillDestination {
  return {
    agents: plan.agents,
    scope: plan.scope,
    root: plan.sourceRoot,
    location: plan.location,
  };
}

function compatibilityForPlan(plan: CompatibilityPlan): CompatibilityDestination {
  return { agents: plan.agents, root: plan.root, location: plan.location };
}

async function inspectCompatibilityRoot(
  suite: BundledSuite,
  destination: SkillDestination,
  compatibility: CompatibilityDestination,
): Promise<CompatibilityPlan> {
  try {
    const previous = await readManagedManifest(compatibility.root, suite.binary);
    if (previous && !ownsManifest(suite, previous)) {
      throw new SkillInstallerError(
        'SKILL_CONFLICT',
        'A compatibility destination is managed by another CLI package',
        'Remove the conflicting installation and retry setup.',
      );
    }
    const actions: CompatibilityLinkAction[] = [];
    for (const name of Object.keys(suite.skills)) {
      const source = containedPath(destination.root, name);
      const target = containedPath(compatibility.root, name);
      if (!(await pathExists(target))) {
        actions.push({ action: 'create', name, source, target });
        continue;
      }
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        const linked = resolve(dirname(target), await readlink(target));
        if (linked === source) {
          actions.push({ action: 'reuse', name, source, target });
          continue;
        }
        throw new SkillInstallerError(
          'SKILL_CONFLICT',
          'A compatibility Skill links to another location',
          'Remove the conflicting link and retry setup.',
        );
      }
      if (previous?.skills[name]) {
        const actual = await hashSkillDirectory(target);
        if (actual === previous.skills[name]) {
          actions.push({ action: 'replace', name, source, target });
          continue;
        }
        throw new SkillInstallerError(
          'SKILL_CONFLICT',
          'A managed compatibility Skill was modified',
          'Review the modified Skill before retrying setup.',
        );
      }
      throw new SkillInstallerError(
        'SKILL_CONFLICT',
        'A same-named compatibility Skill already exists',
        'Remove the conflicting Skill and retry setup.',
      );
    }
    for (const name of Object.keys(previous?.skills ?? {}).filter(
      (name) => suite.skills[name] === undefined,
    )) {
      const source = containedPath(destination.root, name);
      const target = containedPath(compatibility.root, name);
      if (!(await pathExists(target))) {
        continue;
      }
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        if (resolve(dirname(target), await readlink(target)) !== source) {
          throw new SkillInstallerError(
            'SKILL_CONFLICT',
            'An obsolete compatibility Skill links to another location',
            'Review the conflicting link before retrying setup.',
          );
        }
      } else if ((await hashSkillDirectory(target)) !== previous?.skills[name]) {
        throw new SkillInstallerError(
          'SKILL_CONFLICT',
          'An obsolete managed compatibility Skill was modified',
          'Review the modified Skill before retrying setup.',
        );
      }
      actions.push({ action: 'remove', name, source, target });
    }
    return {
      agents: compatibility.agents,
      scope: destination.scope,
      root: compatibility.root,
      location: compatibility.location,
      sourceRoot: destination.root,
      actions,
    };
  } catch (error) {
    if (error instanceof CompatibilitySkillError) {
      throw error;
    }
    const failure =
      error instanceof SkillInstallerError
        ? error
        : new SkillInstallerError(
            'SKILL_INSTALLATION_FAILED',
            'A compatibility destination could not be inspected',
            'Check the destination permissions and retry setup.',
          );
    throw new CompatibilitySkillError(failure, {
      agents: compatibility.agents,
      scope: destination.scope,
      location: compatibility.location,
    });
  }
}

export async function inspectCompatibilityLinks(
  suite: BundledSuite,
  destinations: readonly SkillDestination[],
): Promise<CompatibilityPlan[]> {
  const plans: CompatibilityPlan[] = [];
  for (const destination of destinations) {
    for (const compatibility of destination.compatibility ?? []) {
      plans.push(await inspectCompatibilityRoot(suite, destination, compatibility));
    }
  }
  return plans;
}

export async function synchronizeCompatibilityPlan(
  suite: BundledSuite,
  plan: CompatibilityPlan,
): Promise<void> {
  const lock = await acquireMutationLock(plan.root, suite.binary);
  try {
    const current = await inspectCompatibilityRoot(
      suite,
      destinationForPlan(plan),
      compatibilityForPlan(plan),
    );
    for (const action of current.actions) {
      if (action.action === 'reuse') {
        continue;
      }
      if (action.action === 'replace' || action.action === 'remove') {
        await rm(action.target, { recursive: true });
      }
      if (action.action === 'create' || action.action === 'replace') {
        await symlink(
          process.platform === 'win32' ? action.source : relative(plan.root, action.source),
          action.target,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
    }
    await rm(containedPath(plan.root, manifestFilename(suite.binary)), { force: true });
  } finally {
    await lock.release();
  }
}
