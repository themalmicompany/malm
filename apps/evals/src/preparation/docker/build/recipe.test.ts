import { expect, test } from 'vitest';
import { recipeFor } from './recipe.ts';

const localSource = { kind: 'local', path: 'tool' } as const;
const recorderSha256 = 'a'.repeat(64);

test('the local recipe refuses when no verified executable was staged', async () => {
  await expect(
    recipeFor({ source: localSource, command: 'mytool', context: '/tmp/context', recorderSha256 }),
  ).rejects.toMatchObject({
    name: 'PreparationPodError',
    code: 'PREPARATION_LOCAL_SOURCE_INVALID',
  });
});
