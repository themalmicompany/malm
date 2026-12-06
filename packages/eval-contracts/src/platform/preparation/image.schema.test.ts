import { expect, test } from 'vitest';
import { preparationFinishedSchema, preparationPodStoppedSchema } from './resources.schema.ts';

const podReceipt = {
  schema_version: 1 as const,
  preparation_sha256: 'a'.repeat(64),
  exit_code: null,
  kind: 'pod' as const,
};

test('the prepared stop receipt accepts the tagged pod receipt', () => {
  expect(preparationPodStoppedSchema.parse(podReceipt)).toStrictEqual(podReceipt);
});

test('a pod receipt cannot satisfy the drained-and-stopped receipt', () => {
  expect(preparationFinishedSchema.safeParse(podReceipt).success).toStrictEqual(false);
});

test('the prepared stop receipt refuses an untagged or differently tagged receipt', () => {
  const untagged = { schema_version: 1, preparation_sha256: 'a'.repeat(64), exit_code: null };
  expect(preparationPodStoppedSchema.safeParse(untagged).success).toStrictEqual(false);
  expect(
    preparationPodStoppedSchema.safeParse({ ...podReceipt, kind: 'systemd' }).success,
  ).toStrictEqual(false);
});
