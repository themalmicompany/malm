import { expect, test } from 'vitest';
import { resolveDestinations } from './targets.ts';

// Pins the resolver only: skill-lifecycle.ts currently passes compatibility: [] for project installs (#66).
test('project Skills install once under .agents with a compatibility root per agent', () => {
  expect(resolveDestinations({ scope: 'project', projectDir: '/work/app' })).toStrictEqual([
    {
      agents: ['codex', 'claude', 'opencode', 'cursor'],
      scope: 'project',
      root: '/work/app/.agents/skills',
      location: '.agents/skills',
      compatibility: [
        { agents: ['claude'], root: '/work/app/.claude/skills', location: '.claude/skills' },
        { agents: ['opencode'], root: '/work/app/.opencode/skills', location: '.opencode/skills' },
        { agents: ['cursor'], root: '/work/app/.cursor/skills', location: '.cursor/skills' },
      ],
    },
  ]);
});

test('global Skills use the home directory, with OpenCode under .config', () => {
  expect(resolveDestinations({ scope: 'global', homeDir: '/home/u' })).toStrictEqual([
    {
      agents: ['codex', 'claude', 'opencode', 'cursor'],
      scope: 'global',
      root: '/home/u/.agents/skills',
      location: '~/.agents/skills',
      compatibility: [
        { agents: ['claude'], root: '/home/u/.claude/skills', location: '~/.claude/skills' },
        {
          agents: ['opencode'],
          root: '/home/u/.config/opencode/skills',
          location: '~/.config/opencode/skills',
        },
        { agents: ['cursor'], root: '/home/u/.cursor/skills', location: '~/.cursor/skills' },
      ],
    },
  ]);
});

test('a project install without a project directory is refused as unsafe', () => {
  expect(() => resolveDestinations({ scope: 'project' })).toThrow(
    expect.objectContaining({ code: 'SKILL_PATH_UNSAFE' }),
  );
});
