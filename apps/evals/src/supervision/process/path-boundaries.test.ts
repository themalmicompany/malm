import { expect, test } from 'vitest';
import { recoveryCgroupSchema } from './recovery.schema.ts';
import { evidenceLink } from '../../results/html/state/html-format.ts';

test.each([
  ['/system.slice/malm-task.scope', true],
  ['/system.slice/../malm-task.scope', false],
  ['/system.slice/./malm-task.scope', false],
  ['/system.slice//malm-task.scope', false],
])('recovery process group %s remains canonical', (path, valid) => {
  expect(recoveryCgroupSchema.safeParse(path).success).toBe(valid);
});

test('evidence links allow dot-prefixed filenames and reject parent traversal', () => {
  expect(evidenceLink('/tmp/execution', '..notes', 'evidence')).toBe(
    '<a href="../..notes">evidence</a>',
  );
  expect(evidenceLink('/tmp/execution', '../outside', 'evidence')).toBe(
    'evidence (outside this execution; link omitted)',
  );
});
