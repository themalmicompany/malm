import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { relative, resolve } from 'node:path';
import {
  containedPath,
  inspectInstalledSkill,
  ownsManifest,
  readManagedManifest,
  SkillInstallerError,
  type BundledSuite,
} from './manifest.ts';
import type {
  agentTargetSchema,
  compatibilityDestinationSchema,
  discoveryCopySchema,
  installScopeSchema,
  skillDestinationSchema,
  skillLifecycleStatusSchema,
} from './targets.schema.ts';
import type { z } from 'zod';
import { errorCode } from '@malm/os-compat';

export type AgentTarget = z.infer<typeof agentTargetSchema>;
export type InstallScope = z.infer<typeof installScopeSchema>;
export type CompatibilityDestination = z.infer<typeof compatibilityDestinationSchema>;

const sharedAgents: AgentTarget[] = ['codex', 'claude', 'opencode', 'cursor'];

export type SkillDestination = z.infer<typeof skillDestinationSchema>;

export type DiscoveryCopy = z.infer<typeof discoveryCopySchema>;

const projectLocations: Record<AgentTarget, string> = {
  codex: '.agents/skills',
  claude: '.claude/skills',
  opencode: '.opencode/skills',
  cursor: '.cursor/skills',
};

const globalLocations: Record<AgentTarget, string> = {
  codex: '.agents/skills',
  claude: '.claude/skills',
  opencode: '.config/opencode/skills',
  cursor: '.cursor/skills',
};

function destinationRoot(input: {
  agent: AgentTarget;
  scope: InstallScope;
  projectDir?: string;
  homeDir: string;
}): { root: string; location: string } {
  const location =
    input.scope === 'project' ? projectLocations[input.agent] : globalLocations[input.agent];
  if (input.scope === 'project') {
    if (!input.projectDir) {
      throw new SkillInstallerError(
        'SKILL_PATH_UNSAFE',
        'Project directory is required for project Skill installation',
        'Provide an explicit project directory and retry setup.',
      );
    }
    return { root: resolve(input.projectDir, location), location };
  }
  return { root: resolve(input.homeDir, location), location: `~/${location}` };
}

export function resolveDestinations(input: {
  scope: InstallScope;
  projectDir?: string;
  homeDir?: string;
}): SkillDestination[] {
  const shared = destinationRoot({
    agent: 'codex',
    scope: input.scope,
    ...(input.projectDir ? { projectDir: input.projectDir } : {}),
    homeDir: input.homeDir ?? homedir(),
  });
  const compatibilityAgents: AgentTarget[] = ['claude', 'opencode', 'cursor'];
  const compatibility = compatibilityAgents.map((agent) => ({
    agents: [agent],
    ...destinationRoot({
      agent,
      scope: input.scope,
      ...(input.projectDir ? { projectDir: input.projectDir } : {}),
      homeDir: input.homeDir ?? homedir(),
    }),
  }));
  return [
    {
      agents: sharedAgents,
      scope: input.scope,
      ...shared,
      compatibility,
    },
  ];
}

function discoveryDestinations(input: {
  projectDir: string;
  homeDir: string;
  scope?: InstallScope;
}): Array<SkillDestination & { agent: AgentTarget }> {
  const scopes: InstallScope[] = input.scope ? [input.scope] : ['project', 'global'];
  return scopes.map((scope) => ({
    agent: 'codex',
    agents: sharedAgents,
    scope,
    ...destinationRoot({
      agent: 'codex',
      scope,
      projectDir: input.projectDir,
      homeDir: input.homeDir,
    }),
  }));
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export async function inspectDiscoveryCopies(input: {
  suite: BundledSuite;
  projectDir: string;
  homeDir?: string;
  scope?: InstallScope;
}): Promise<DiscoveryCopy[]> {
  const copies: DiscoveryCopy[] = [];
  for (const destination of discoveryDestinations({
    projectDir: resolve(input.projectDir),
    homeDir: resolve(input.homeDir ?? homedir()),
    ...(input.scope ? { scope: input.scope } : {}),
  })) {
    const manifest = await readManagedManifest(destination.root, input.suite.binary);
    for (const [skill, expectedHash] of Object.entries(input.suite.skills)) {
      if (!(await exists(containedPath(destination.root, skill)))) {
        continue;
      }
      const skillPath = containedPath(destination.root, skill);
      const info = await lstat(skillPath);
      if (
        info.isDirectory() &&
        !info.isSymbolicLink() &&
        (await readdir(skillPath, { recursive: true, withFileTypes: true })).every((entry) =>
          entry.isDirectory(),
        )
      ) {
        continue;
      }
      const inspection = await inspectInstalledSkill(
        destination.root,
        skill,
        expectedHash,
        manifest,
      );
      let state: DiscoveryCopy['state'];
      if (!manifest?.skills[skill]) {
        state = 'unmanaged';
      } else if (!ownsManifest(input.suite, manifest)) {
        state = 'different_owner';
      } else if (manifest.version !== input.suite.version) {
        state = 'outdated';
      } else {
        state = inspection.state === 'installed' ? 'managed' : 'managed_modified';
      }
      copies.push({
        agent: destination.agent,
        scope: destination.scope,
        root: destination.root,
        location:
          destination.scope === 'global'
            ? destination.location
            : relative(input.projectDir, destination.root) || '.',
        skill,
        state,
      });
    }
  }
  return copies;
}

export type SkillLifecycleStatus = z.infer<typeof skillLifecycleStatusSchema>;

/** Priority-ordered status derived from raw per-copy discovery states. */
export function aggregateDiscoveryStatus(
  copies: readonly DiscoveryCopy[],
  expectedSkills: readonly string[],
): SkillLifecycleStatus {
  const copiesByLocation = new Map<string, DiscoveryCopy>();
  for (const copy of copies) {
    const key = `${copy.root}:${copy.skill}`;
    if (!copiesByLocation.has(key)) {
      copiesByLocation.set(key, copy);
    }
  }
  const uniqueCopies = [...copiesByLocation.values()];
  const conflicts = uniqueCopies.some(
    (copy) => copy.state === 'unmanaged' || copy.state === 'different_owner',
  );
  const modified = uniqueCopies.some(
    (copy) => copy.state === 'managed_modified' || copy.state === 'outdated',
  );
  const skillRoots = new Map<string, Set<string>>();
  for (const copy of uniqueCopies) {
    const key = `${copy.agent}:${copy.skill}`;
    const roots = skillRoots.get(key) ?? new Set<string>();
    roots.add(copy.root);
    skillRoots.set(key, roots);
  }
  const shadowed = [...skillRoots.entries()].some(
    ([key, roots]) =>
      roots.size > 1 &&
      uniqueCopies.some(
        (copy) => `${copy.agent}:${copy.skill}` === key && copy.state !== 'managed',
      ),
  );
  const present = new Set(uniqueCopies.map((copy) => copy.skill));
  return conflicts
    ? 'conflicting'
    : shadowed
      ? 'shadowed'
      : modified
        ? 'outdated'
        : present.size === 0
          ? 'missing'
          : expectedSkills.every((skill) => present.has(skill))
            ? 'installed'
            : 'partial';
}
