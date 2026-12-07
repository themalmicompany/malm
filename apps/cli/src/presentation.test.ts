import { expect, test } from 'vitest';
import { shellArgument } from './presentation.ts';

test('shellArgument quotes only arguments that need it', () => {
  expect(
    ['malm', '--profile', 'a@b%c+d=e:f,g./h_i-j', 'two words', "it's", '', '$HOME', '=ls'].map(
      shellArgument,
    ),
  ).toStrictEqual([
    'malm',
    '--profile',
    'a@b%c+d=e:f,g./h_i-j',
    "'two words'",
    "'it'\\''s'",
    "''",
    "'$HOME'",
    "'=ls'",
  ]);
});
