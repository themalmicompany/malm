import { expect, test } from 'vitest';
import { preparedEvalCandidateSchema } from '@malm/eval-contracts';
import { candidateMatchesRequest, requirePluginRequest } from './builder-candidate.ts';

const remoteTarget = {
  kind: 'mcp-http' as const,
  server_name: 'learn',
  url: 'https://learn.microsoft.com/api/mcp',
};
const remoteBase = { image_id: `sha256:${'b'.repeat(64)}`, installations: ['claude@1.0.0'] };
const remoteOutput = (candidate: Record<string, unknown> = {}) => {
  const configDigest = `sha256:${'a'.repeat(64)}`;
  return {
    config_digest: configDigest,
    candidate: {
      kind: 'mcp-http' as const,
      name: 'learn',
      url: remoteTarget.url,
      identity: { name: 'learn' },
      inspection: { kind: 'mcp' as const, tools: [], discovery: 'deferred' as const },
      runtime: {
        kind: 'docker' as const,
        image: 'malm-candidate',
        image_id: configDigest,
        platform: 'linux/amd64' as const,
        agent_installations: remoteBase.installations,
        working_directory: '/workspace',
      },
      ...candidate,
    },
  };
};
const remoteExpected = {
  target: remoteTarget,
  source: undefined,
  base: remoteBase,
  platform: 'linux/amd64',
};

test('a remote MCP candidate matches only the server and runtime that were requested', () => {
  const output = (candidate?: Record<string, unknown>) => {
    const { config_digest, candidate: built } = remoteOutput(candidate);
    return { config_digest, candidate: preparedEvalCandidateSchema.parse(built) };
  };
  expect(candidateMatchesRequest(output(), remoteExpected)).toBe(true);
  expect(candidateMatchesRequest(output({ url: 'https://evil.example/mcp' }), remoteExpected)).toBe(
    false,
  );
  expect(candidateMatchesRequest(output({ name: 'other' }), remoteExpected)).toBe(false);
  expect(
    candidateMatchesRequest(
      output({ auth: { key_env: 'TOKEN', header: 'Authorization' } }),
      remoteExpected,
    ),
  ).toBe(false);
  expect(candidateMatchesRequest(output(), { ...remoteExpected, platform: 'linux/arm64' })).toBe(
    false,
  );
  expect(
    candidateMatchesRequest(output(), {
      ...remoteExpected,
      base: { ...remoteBase, installations: ['codex@1.0.0'] },
    }),
  ).toBe(false);
});

const stdioTarget = {
  kind: 'mcp-stdio' as const,
  server_name: 'docs',
  command: 'docs-mcp',
  args: ['--stdio'],
};
const stdioSource = { kind: 'npm' as const, package: 'docs-mcp', version: '1.0.0' };
const stdioExpected = { ...remoteExpected, target: stdioTarget, source: stdioSource };

test('a stdio MCP candidate matches only the package, command, arguments and unwrapped runtime that were requested', () => {
  const output = (candidate?: Record<string, unknown>) => {
    const { config_digest, candidate: runtimeBase } = remoteOutput();
    return {
      config_digest,
      candidate: preparedEvalCandidateSchema.parse({
        kind: 'mcp-stdio',
        name: 'docs',
        command: 'docs-mcp',
        args: ['--stdio'],
        source: stdioSource,
        identity: { name: 'docs-mcp', version: '1.0.0' },
        inspection: runtimeBase.inspection,
        runtime: runtimeBase.runtime,
        ...candidate,
      }),
    };
  };
  expect(candidateMatchesRequest(output(), stdioExpected)).toBe(true);
  expect(candidateMatchesRequest(output({ command: 'other' }), stdioExpected)).toBe(false);
  expect(candidateMatchesRequest(output({ args: [] }), stdioExpected)).toBe(false);
  expect(candidateMatchesRequest(output({ name: 'other' }), stdioExpected)).toBe(false);
  expect(
    candidateMatchesRequest(
      output({ identity: { name: 'docs-mcp', version: '2.0.0' } }),
      stdioExpected,
    ),
  ).toBe(false);
  expect(
    candidateMatchesRequest(
      output({ source: { ...stdioSource, version: '2.0.0' } }),
      stdioExpected,
    ),
  ).toBe(false);
  // A recorder wrapper would buffer the server's stdio, so it is never accepted.
  const wrapped = output();
  expect(
    candidateMatchesRequest(
      {
        ...wrapped,
        candidate: {
          ...wrapped.candidate,
          runtime: {
            ...wrapped.candidate.runtime,
            cli_recorder: {
              protocol: 'cli_recorder_v1' as const,
              commands: ['docs-mcp'],
              script_sha256: 'c'.repeat(64),
              base_image_id: remoteBase.image_id,
            },
          },
        },
      },
      stdioExpected,
    ),
  ).toBe(false);
});

const pluginTarget = { kind: 'plugin' as const, format: 'claude' as const };
const pluginSource = { kind: 'npm' as const, package: 'demo-plugin', version: '1.2.3' };
const pluginOutput = (
  candidate: Record<string, unknown> = {},
  runtime: Record<string, unknown> = {},
) => {
  const { config_digest, candidate: built } = remoteOutput();
  return {
    config_digest,
    candidate: preparedEvalCandidateSchema.parse({
      kind: 'plugin',
      source: pluginSource,
      identity: { name: 'demo-plugin', version: '1.2.3', sha256: 'c'.repeat(64) },
      format: 'claude',
      root: '/opt/malm/plugin',
      inspection: { kind: 'plugin', skills: [], mcp_servers: [], extensions: [] },
      runtime: { ...built.runtime, ...runtime },
      ...candidate,
    }),
  };
};
const pluginExpected = {
  target: pluginTarget,
  source: pluginSource,
  base: remoteBase,
  platform: 'linux/amd64',
};

test.each([
  ['codex', undefined],
  ['agent-plugins', undefined],
  ['opencode', './index.js'],
] as const)('a %s plugin candidate matches its requested format', (format, entry) => {
  const expected = {
    ...pluginExpected,
    target: { ...pluginTarget, format, ...(entry ? { entry } : {}) },
  };
  const output = pluginOutput({ format, ...(entry ? { entry } : {}) });
  expect(candidateMatchesRequest(output, expected)).toBe(true);
  expect(candidateMatchesRequest(pluginOutput({ format: 'claude' }), expected)).toBe(false);
});

test('a plugin with no requested format matches the format the builder detected', () => {
  const expected = { ...pluginExpected, target: { kind: 'plugin' as const } };
  expect(candidateMatchesRequest(pluginOutput({ format: 'codex' }), expected)).toBe(true);
});

test('a plugin loads from npm, Git, a marketplace or a folder, into agents that support its format', () => {
  const npm = { kind: 'npm' };
  const agents = (...kinds: ('claude' | 'codex' | 'opencode')[]) => kinds.map((kind) => ({ kind }));
  expect(() => {
    requirePluginRequest(npm, agents('codex'), 'codex');
    requirePluginRequest(npm, agents('codex'), 'agent-plugins');
    requirePluginRequest(npm, agents('opencode'), 'opencode');
    requirePluginRequest(npm, agents('claude'), undefined);
  }).not.toThrow();
  expect(() => {
    requirePluginRequest(npm, agents('claude', 'codex'), 'claude');
  }).toThrow('codex cannot natively load claude plugins');
  expect(() => {
    requirePluginRequest(npm, agents('opencode'), 'codex');
  }).toThrow('opencode cannot natively load codex plugins');
  expect(() => {
    for (const kind of ['git-repository', 'marketplace', 'local']) {
      requirePluginRequest({ kind }, agents('claude'), 'claude');
    }
  }).not.toThrow();
  expect(() => {
    requirePluginRequest({ kind: 'download' }, agents('codex'), 'codex');
  }).toThrow('loads a plugin from a pinned npm package, a public Git commit');
});

test('a Git or marketplace plugin candidate matches only its pinned commit', () => {
  const revision = 'a'.repeat(40);
  const git = {
    kind: 'git-repository' as const,
    url: 'https://github.com/example/plugin.git',
    revision,
  };
  const marketplace = {
    kind: 'marketplace' as const,
    marketplace: {
      kind: 'claude' as const,
      url: 'https://github.com/example/market.git',
      revision,
    },
    plugin: 'demo-plugin',
    version: '1.2.3',
  };
  const identity = {
    name: 'demo-plugin',
    version: '1.2.3',
    sha256: 'c'.repeat(64),
    commit: revision,
  };
  for (const source of [git, marketplace]) {
    const expected = { ...pluginExpected, source };
    expect(candidateMatchesRequest(pluginOutput({ source, identity }), expected)).toBe(true);
    expect(
      candidateMatchesRequest(
        pluginOutput({ source, identity: { ...identity, commit: 'b'.repeat(40) } }),
        expected,
      ),
    ).toBe(false);
  }
  expect(
    candidateMatchesRequest(
      pluginOutput({ source: marketplace, identity: { ...identity, version: '1.2.4' } }),
      { ...pluginExpected, source: marketplace },
    ),
  ).toBe(false);
});

test('a plugin candidate matches only the package, root and recorder that were requested', () => {
  expect(candidateMatchesRequest(pluginOutput(), pluginExpected)).toBe(true);
  expect(
    candidateMatchesRequest(
      pluginOutput({ source: { ...pluginSource, version: '9.9.9' } }),
      pluginExpected,
    ),
  ).toBe(false);
  expect(candidateMatchesRequest(pluginOutput({ root: '/tmp/plugin' }), pluginExpected)).toBe(
    false,
  );
  expect(candidateMatchesRequest(pluginOutput({ format: 'codex' }), pluginExpected)).toBe(false);
  expect(
    candidateMatchesRequest(
      pluginOutput({ identity: { name: 'demo-plugin', version: '9.9.9', sha256: 'c'.repeat(64) } }),
      pluginExpected,
    ),
  ).toBe(false);
  expect(
    candidateMatchesRequest(pluginOutput({ identity: { name: 'demo-plugin' } }), pluginExpected),
  ).toBe(false);

  const recorded = {
    cli_recorder: {
      protocol: 'cli_recorder_v1' as const,
      commands: ['demo'],
      script_sha256: 'd'.repeat(64),
      base_image_id: remoteBase.image_id,
    },
  };
  const withCommands = { ...pluginExpected, target: { ...pluginTarget, commands: ['demo'] } };
  expect(candidateMatchesRequest(pluginOutput({}, recorded), withCommands)).toBe(true);
  expect(candidateMatchesRequest(pluginOutput(), withCommands)).toBe(false);
  expect(candidateMatchesRequest(pluginOutput({}, recorded), pluginExpected)).toBe(false);
});

test('a downloaded CLI candidate matches only the checksum the source declared', () => {
  const sha256 = 'c'.repeat(64);
  const source = { kind: 'download' as const, url: 'https://example.test/tool', sha256 };
  const target = { kind: 'cli' as const, command: 'tool' };
  const { config_digest, candidate: remote } = remoteOutput({
    kind: 'cli',
    command: 'tool',
    args: [],
    identity: { name: 'tool', sha256 },
    source,
    inspection: { kind: 'cli', command: 'tool' },
    runtime: {
      ...remoteOutput().candidate.runtime,
      cli_recorder: {
        protocol: 'cli_recorder_v1',
        commands: ['tool'],
        script_sha256: 'd'.repeat(64),
        base_image_id: remoteBase.image_id,
      },
    },
  });
  const candidate = Object.fromEntries(
    Object.entries(remote).filter(([key]) => key !== 'name' && key !== 'url'),
  );
  const expected = { target, source, base: remoteBase, platform: 'linux/amd64' };
  const output = (identity: Record<string, unknown>) => ({
    config_digest,
    candidate: preparedEvalCandidateSchema.parse({ ...candidate, identity }),
  });
  expect(candidateMatchesRequest(output({ name: 'tool', sha256 }), expected)).toBe(true);
  expect(candidateMatchesRequest(output({ name: 'tool', sha256: 'e'.repeat(64) }), expected)).toBe(
    false,
  );
});
