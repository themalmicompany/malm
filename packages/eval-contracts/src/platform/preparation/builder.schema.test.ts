import { expect, test } from 'vitest';
import { preparationBuilderRequestSchema } from './builder.schema.ts';

const runtimeBase = {
  archive: '/builder/base.tar.gz' as const,
  digest: `sha256:${'a'.repeat(64)}`,
  sha256: 'b'.repeat(64),
  bytes: 1024,
  unpacked_bytes: 2048,
  platform: 'linux/amd64' as const,
  installations: ['claude@1.0.0'],
};
const request = {
  record_cli: false,
  runtime_base: runtimeBase,
  disk_bytes: 1024 ** 2,
  timeout_ms: 60000,
};
const remote = {
  kind: 'mcp-http' as const,
  server_name: 'learn',
  url: 'https://learn.microsoft.com/api/mcp',
};

test('a remote HTTP MCP builder request needs no source', () => {
  expect(preparationBuilderRequestSchema.parse({ ...request, interface: remote })).toStrictEqual({
    ...request,
    interface: remote,
  });
});

test('a CLI builder request still requires its source', () => {
  const result = preparationBuilderRequestSchema.safeParse({
    ...request,
    record_cli: true,
    interface: { kind: 'cli', command: 'tool' },
  });
  expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toStrictEqual([
    { path: ['source'], message: 'Only a remote HTTP MCP server may omit its source.' },
  ]);
});
