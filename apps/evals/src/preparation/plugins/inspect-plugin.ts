import { readFile, readdir } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseJson } from '@malm/contracts';
import { type EvalInterface, type PluginFormat } from '@malm/eval-contracts';
import {
  pluginManifestSchema,
  pluginPackageSchema,
  pluginMcpConfigSchema,
  missingPluginFileSchema,
} from './inspect-plugin.schema.ts';

const readJson = async (root: string, path: string) => {
  const absolute = resolve(root, path);
  const local = relative(root, absolute);
  if (local.startsWith('..') || isAbsolute(local)) {
    throw new Error(`Plugin path ${path} escapes its package root.`);
  }
  try {
    return parseJson(await readFile(absolute, 'utf8'));
  } catch (error) {
    if (missingPluginFileSchema.safeParse(error).success) {
      return undefined;
    }
    throw error;
  }
};

export const inspectPlugin = async (
  root: string,
  target: Extract<EvalInterface, { kind: 'plugin' }>,
) => {
  const portable =
    !target.format || target.format === 'agent-plugins'
      ? await readJson(root, 'plugin.json')
      : undefined;
  const claude =
    !target.format || target.format === 'claude'
      ? await readJson(root, '.claude-plugin/plugin.json')
      : undefined;
  const codex =
    !target.format || target.format === 'codex'
      ? await readJson(root, '.codex-plugin/plugin.json')
      : undefined;
  const pkg = await readJson(root, 'package.json');
  const available: PluginFormat[] = [];
  if (portable !== undefined) {
    available.push('agent-plugins');
  }
  if (claude !== undefined) {
    available.push('claude');
  }
  if (codex !== undefined) {
    available.push('codex');
  }
  if (!available.length && (pkg !== undefined || target.entry)) {
    available.push('opencode');
  }
  const format =
    target.format ??
    (available.includes('agent-plugins')
      ? 'agent-plugins'
      : available.length === 1
        ? available[0]
        : undefined);
  if (!format) {
    throw new Error(
      'Plugin format is ambiguous or unknown. Set interface.format to claude, codex, opencode or agent-plugins.',
    );
  }
  if (target.entry && format !== 'opencode') {
    throw new Error('interface.entry applies only to OpenCode JavaScript or TypeScript plugins.');
  }
  const manifest =
    format === 'opencode'
      ? pluginPackageSchema.parse(
          pkg ?? { name: basename(target.entry ?? '', extname(target.entry ?? '')) },
        )
      : pluginManifestSchema.parse(
          format === 'claude' ? claude : format === 'codex' ? codex : portable,
        );
  if (
    format === 'agent-plugins' &&
    ('$schema' in manifest ? manifest.$schema : undefined) !==
      'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
  ) {
    throw new Error('Portable plugins require the Agent Plugins 1.0.0 schema in root plugin.json.');
  }
  const declaredSkills =
    'skills' in manifest && manifest.skills
      ? Array.isArray(manifest.skills)
        ? manifest.skills
        : [manifest.skills]
      : [];
  const skillPaths = [...new Set(['skills', ...declaredSkills])];
  const skills: string[] = [];
  for (const path of skillPaths) {
    const local = relative(root, resolve(root, path));
    if (local.startsWith('..') || isAbsolute(local)) {
      throw new Error('Plugin skill paths must remain inside the package.');
    }
    const directSkill = await readFile(join(root, path, 'SKILL.md')).catch((error) => {
      if (missingPluginFileSchema.safeParse(error).success) {
        return undefined;
      }
      throw error;
    });
    if (directSkill) {
      skills.push(basename(path));
      continue;
    }
    const entries = await readdir(join(root, path), { withFileTypes: true }).catch((error) => {
      if (missingPluginFileSchema.safeParse(error).success) {
        return [];
      }
      throw error;
    });
    for (const entry of entries.filter((item) => item.isDirectory())) {
      try {
        await readFile(join(root, path, entry.name, 'SKILL.md'));
        skills.push(entry.name);
      } catch (error) {
        if (!missingPluginFileSchema.safeParse(error).success) {
          throw error;
        }
      }
    }
  }
  const serverNames = new Set<string>();
  const declared = 'mcpServers' in manifest ? manifest.mcpServers : undefined;
  if (declared && typeof declared === 'object' && !Array.isArray(declared)) {
    Object.keys(declared).forEach((name) => serverNames.add(name));
  }
  const mcpPaths =
    typeof declared === 'string'
      ? [declared]
      : Array.isArray(declared)
        ? declared
        : [format === 'agent-plugins' ? 'mcp.json' : '.mcp.json'];
  for (const path of mcpPaths) {
    const config = await readJson(root, path);
    if (config !== undefined) {
      Object.keys(pluginMcpConfigSchema.parse(config).mcpServers).forEach((name) =>
        serverNames.add(name),
      );
    }
  }
  const entries = await readdir(root);
  const extensions = [
    ...new Set([
      ...('extensions' in manifest ? Object.keys(manifest.extensions ?? {}) : []),
      ...['hooks', 'agents', 'commands'].filter((name) => name in manifest),
      ...entries.filter(
        (name) =>
          ['hooks', 'agents', 'commands'].includes(name) ||
          /^(?:[a-z][a-z0-9-]*\.){2,}[a-z][a-z0-9-]*$/u.test(name),
      ),
    ]),
  ].sort();
  const entry = target.entry;
  if (entry) {
    const local = relative(root, resolve(root, entry));
    if (local.startsWith('..') || isAbsolute(local)) {
      throw new Error('OpenCode entry must remain inside the package.');
    }
    await readFile(resolve(root, entry));
  }
  return {
    identity: { name: manifest.name, ...(manifest.version ? { version: manifest.version } : {}) },
    format,
    ...(target.entry ? { entry: target.entry } : {}),
    inspection: {
      kind: 'plugin' as const,
      skills: [...new Set(skills)].sort(),
      mcp_servers: [...serverNames].sort(),
      extensions,
    },
  };
};
