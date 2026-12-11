import { expect, test } from 'vitest';
import { inputInventorySchema, setupOptionsSchema } from './setup.schema.ts';

const messages = (options: object) => {
  const result = setupOptionsSchema.safeParse(options);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

test('--resume with --refresh-connections is refused', () => {
  expect(messages({ resume: true, refreshConnections: true })).toStrictEqual([
    'Resume preserves frozen connection pins. Finish or reconcile it before refreshing connections.',
  ]);
  expect(messages({ resume: true })).toStrictEqual([]);
  expect(messages({ refreshConnections: true })).toStrictEqual([]);
});

test('--input and --input-manifest are mutually exclusive', () => {
  expect(messages({ input: ['a.txt'], inputManifest: 'inputs.json' })).toStrictEqual([
    'Use either --input or --input-manifest, not both.',
  ]);
  expect(messages({ input: ['a.txt'] })).toStrictEqual([]);
  expect(messages({ inputManifest: 'inputs.json' })).toStrictEqual([]);
});

test.each([
  { resume: true },
  { evaluation: '20000000-0000-4000-8000-000000000001' },
  { input: ['a.txt'] },
  { inputManifest: 'inputs.json' },
  { refreshConnections: true },
])('--init refuses to combine with %o', (options) => {
  expect(messages({ init: true, ...options })).toStrictEqual([
    '--init creates a local draft; do not combine it with synchronization or recovery options.',
  ]);
});

test.each([
  { name: 'safe nested paths', files: ['a.txt', 'dir/b.json'], ok: true },
  { name: 'absolute path', files: ['/etc/passwd'], ok: false },
  { name: 'parent traversal', files: ['../secret.txt'], ok: false },
  { name: 'dot segment', files: ['./a.txt'], ok: false },
  { name: 'ignored directory', files: ['node_modules/x.js'], ok: false },
  { name: 'credential file', files: ['dir/auth.json'], ok: false },
  { name: 'duplicate', files: ['a.txt', 'a.txt'], ok: false },
  { name: 'plugin manifests', files: ['p/.claude-plugin/plugin.json', 'p/.mcp.json'], ok: true },
  { name: 'other hidden file', files: ['p/.npmrc'], ok: false },
])('--input-manifest inventory: $name', ({ files, ok }) => {
  expect(inputInventorySchema.safeParse({ files }).success).toBe(ok);
});
