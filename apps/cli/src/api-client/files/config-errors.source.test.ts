import { afterEach, expect, test } from 'vitest';
import { apiErrorResponse } from '@malm/contracts';
import {
  rejectedConfig,
  removeScratch,
  schemaError,
  scratchEvalPath,
  validConfig,
} from './config-errors.fixture.ts';

const invalidRequest = {
  status: 400,
  code: 'INVALID_REQUEST',
  requestId: 'request-1',
  safeRead: false,
};

afterEach(removeScratch);

const cases = [
  {
    name: 'an unsupported source kind',
    config: { ...validConfig(), source: { kind: 'unsupported' } },
    fields: [
      {
        path: ['source', 'kind'],
        code: 'invalid_union',
        message:
          'Choose a source kind that hosted evaluation installs: npm, pypi, local, download, git-repository or marketplace.',
      },
    ],
  },
  {
    name: 'a removed local-project source',
    config: {
      ...validConfig(),
      source: {
        kind: 'local-project',
        path: '.',
        include: ['package.json'],
        build: { kind: 'node', package_manager: 'npm' },
      },
    },
    fields: [
      {
        path: ['source', 'kind'],
        code: 'invalid_union',
        message:
          'Choose a source kind that hosted evaluation installs: npm, pypi, local, download, git-repository or marketplace.',
      },
    ],
  },
  {
    name: 'a go source',
    config: {
      ...validConfig(),
      source: {
        kind: 'go',
        module: 'example.com/cli',
        package: 'example.com/cli',
        version: 'v1.2.3',
      },
    },
    fields: [
      {
        path: ['source', 'kind'],
        code: 'invalid_union',
        message:
          "Go and Cargo sources aren't supported on the local server yet; use npm, PyPI or an uploaded local executable.",
      },
    ],
  },
  {
    name: 'a cargo source',
    config: {
      ...validConfig(),
      source: { kind: 'cargo', package: 'fixture-cli', version: '1.2.3' },
    },
    fields: [
      {
        path: ['source', 'kind'],
        code: 'invalid_union',
        message:
          "Go and Cargo sources aren't supported on the local server yet; use npm, PyPI or an uploaded local executable.",
      },
    ],
  },
  {
    name: 'a git-repository CLI source',
    config: {
      ...validConfig(),
      source: {
        kind: 'git-repository',
        url: 'https://example.test/project.git',
        revision: 'a'.repeat(40),
        include: ['package.json'],
      },
    },
    fields: [
      {
        path: ['source', 'build'],
        code: 'custom',
        message:
          'Add source.build for this executable Git source, or declare interface.kind plugin to load packaged files.',
      },
      {
        path: ['source', 'kind'],
        code: 'custom',
        message:
          'Git repository sources load plugins only on this server. Publish the CLI or MCP server package and use source.kind npm, or upload a built executable with source.kind local.',
      },
    ],
  },
];

test.each(cases)('$name is actionable locally and through the API', async ({ config, fields }) => {
  const local = await rejectedConfig(config);
  expect(local.details).toStrictEqual({ path: scratchEvalPath(), fields });
  expect(apiErrorResponse(schemaError(config), invalidRequest).error.details).toStrictEqual({
    fields,
  });
});
