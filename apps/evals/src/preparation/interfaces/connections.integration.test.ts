import type * as Images from '../runtime/build-image.ts';
import type * as Mcp from './mcp.ts';
import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalConfigSchema, preparedEvalCandidateSchema } from '@malm/eval-contracts';
import { create } from 'tar';
import { config, candidate } from '../../execution/rerun.fixture.ts';
import { preparationPodRunnerEnvironment } from '../pod-mode.ts';

const observed = vi.hoisted(() => ({ inspect: vi.fn(), run: vi.fn(), save: vi.fn() }));
vi.mock('../docker/runner.ts', () => ({ executePreparationDocker: observed.run }));
vi.mock('../docker/context.ts', () => ({
  withPreparationDocker: <T>(_options: unknown, work: () => Promise<T>) => work(),
}));
vi.mock('../../storage/preparations.ts', () => ({
  createPreparationDirectory: () => Promise.resolve('/synthetic-build'),
  savePreparedEvalCandidate: observed.save,
}));
vi.mock('../runtime/build-image.ts', async (original) => ({
  ...(await original<typeof Images>()),
  ensureRuntimeImage: () => Promise.resolve(candidate.runtime),
  buildNpmArchiveImage: () => Promise.resolve(candidate.runtime),
}));
vi.mock('./mcp.ts', async (original) => ({
  ...(await original<typeof Mcp>()),
  inspectHttpMcp: observed.inspect,
}));
const { prepareEvaluation } = await import('../prepare.ts');
const { prepareNpmCandidate } = await import('../sources/npm/prepare-package-archive.ts');

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

test('authenticated HTTP MCP image preparation requires no customer credential or network discovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-connection-prepare-'));
  try {
    const selected = evalConfigSchema.parse({
      ...config,
      env: {
        ...config.env,
        TARGET_KEY: { kind: 'connection', name: 'customer', field: 'api_key' },
      },
      interface: {
        kind: 'mcp-http',
        server_name: 'inventory',
        url: 'https://example.invalid/mcp',
        auth: { header: 'Authorization', key_env: 'TARGET_KEY', prefix: 'Bearer ' },
      },
    });
    const prepared = await prepareEvaluation(directory, selected, undefined, {});
    expect(prepared).toStrictEqual({
      ...candidate,
      auth: { header: 'Authorization', key_env: 'TARGET_KEY', prefix: 'Bearer ' },
      inspection: { kind: 'mcp', tools: [], discovery: 'deferred' },
    });
    expect(observed.inspect).not.toHaveBeenCalled();
    expect(observed.save).toHaveBeenCalledWith(selected.evaluation_id, prepared, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ['a URL with a query', 'https://example.invalid/mcp?token=synthetic', undefined],
  ['an unset auth credential', 'https://example.invalid/mcp', { TARGET_KEY: undefined }],
  ['an empty auth credential', 'https://example.invalid/mcp', { TARGET_KEY: '' }],
  ['an available auth credential', 'https://example.invalid/mcp', { TARGET_KEY: 'synthetic' }],
])(
  'pod HTTP preparation saves the discovery deferral reason for %s',
  async (_label, url, environment) => {
    vi.stubEnv(preparationPodRunnerEnvironment, 'pod');
    observed.inspect.mockImplementationOnce(
      (await vi.importActual<typeof Mcp>('./mcp.ts')).inspectHttpMcp,
    );
    observed.run.mockResolvedValueOnce({ stdout: '{"tools":[]}', stderr: '' });
    const directory = await mkdtemp(join(tmpdir(), 'malm-pod-mcp-prepare-'));
    try {
      const selected = evalConfigSchema.parse({
        ...config,
        interface: {
          kind: 'mcp-http',
          server_name: 'inventory',
          url,
          ...(environment ? { auth: { header: 'Authorization', key_env: 'TARGET_KEY' } } : {}),
        },
      });
      const prepared = await prepareEvaluation(directory, selected, undefined, environment ?? {});
      expect(observed.run.mock.calls.length).toBe(0);
      expect(preparedEvalCandidateSchema.parse(prepared).inspection).toStrictEqual({
        kind: 'mcp',
        tools: [],
        discovery: 'deferred',
        discovery_reason: 'pod-credential-boundary',
      });
      expect(observed.save).toHaveBeenCalledWith(selected.evaluation_id, prepared, undefined);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('connected npm stdio preparation defers discovery until credentials can reach the trial', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-connection-npm-'));
  try {
    const packageDirectory = join(directory, 'package');
    await mkdir(packageDirectory);
    await writeFile(
      join(packageDirectory, 'package.json'),
      '{"name":"example-mcp","version":"1.0.0"}',
    );
    await create({ cwd: directory, file: join(directory, 'candidate.tgz'), gzip: true }, [
      'package',
    ]);
    const selected = evalConfigSchema.parse({
      ...config,
      source: { kind: 'npm', package: 'example-mcp', version: '1.0.0' },
      env: {
        ...config.env,
        TARGET_KEY: { kind: 'connection', name: 'customer', field: 'api_key' },
      },
      interface: {
        kind: 'mcp-stdio',
        server_name: 'example',
        command: 'example-mcp',
      },
    });
    const prepared = await prepareNpmCandidate({
      config: selected,
      preparationDirectory: directory,
    });
    expect(prepared.inspection).toStrictEqual({ kind: 'mcp', tools: [], discovery: 'deferred' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ['README.md', '# no manifest', 'npm archive has no package/package.json.'],
  ['package.json', '{"name":', 'npm archive package.json is invalid JSON.'],
])(
  'npm preparation refuses an archive whose package/%s leaves no valid manifest',
  async (file, content, message) => {
    const directory = await mkdtemp(join(tmpdir(), 'malm-connection-npm-'));
    try {
      await mkdir(join(directory, 'package'));
      await writeFile(join(directory, 'package', file), content);
      await create({ cwd: directory, file: join(directory, 'candidate.tgz'), gzip: true }, [
        'package',
      ]);
      await expect(
        prepareNpmCandidate({
          config: evalConfigSchema.parse({
            ...config,
            source: { kind: 'npm', package: 'example-mcp', version: '1.0.0' },
            interface: {
              kind: 'mcp-stdio',
              server_name: 'example',
              command: 'example-mcp',
            },
          }),
          preparationDirectory: directory,
        }),
      ).rejects.toThrow(message);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
