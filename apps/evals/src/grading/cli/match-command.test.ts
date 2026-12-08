import { expect, test } from 'vitest';
import { compareCommandMatch, matchCommand } from './match-command.ts';

const match = (alternative: {
  prefix: string[];
  flags?: string[];
  options?: Record<string, string>;
}) => ({ any_of: [alternative] });

test('the literal command words must match in order', () => {
  const required = match({ prefix: ['railway', 'logs'] });
  expect(matchCommand(['railway', 'logs', '--tail'], required)).toBe(true);
  expect(matchCommand(['railway', 'status'], required)).toBe(false);
  expect(matchCommand(['railway'], required)).toBe(false);
  expect(compareCommandMatch(['railway'], required)).toStrictEqual({
    matched: false,
    alternative: 0,
    differences: [
      {
        kind: 'prefix',
        expected: 'logs',
        observed: null,
        explanation: 'Expected command word 2 to be "logs"; recorded no value.',
      },
    ],
  });
});

test('a required flag must be recorded', () => {
  const required = match({ prefix: ['app', 'run'], flags: ['--json'] });
  expect(matchCommand(['app', 'run', '--json'], required)).toBe(true);
  expect(compareCommandMatch(['app', 'run'], required)).toStrictEqual({
    matched: false,
    alternative: 0,
    differences: [
      {
        kind: 'flag',
        expected: '--json',
        observed: null,
        explanation: 'Required flag "--json" was not recorded.',
      },
    ],
  });
});

test('a required option matches in both the separate and the = form', () => {
  const required = match({ prefix: ['app', 'run'], options: { '--env': 'prod' } });
  expect(matchCommand(['app', 'run', '--env', 'prod'], required)).toBe(true);
  expect(matchCommand(['app', 'run', '--env=prod'], required)).toBe(true);
  expect(matchCommand(['app', 'run', '--env', 'dev'], required)).toBe(false);
  expect(matchCommand(['app', 'run', '--env=dev'], required)).toBe(false);
  expect(matchCommand(['app', 'run', '--env=production'], required)).toBe(false);
  expect(matchCommand(['app', 'run', '--env'], required)).toBe(false);
  expect(matchCommand(['app', 'run'], required)).toBe(false);
});

test('an = value keeps any further = characters', () => {
  const required = match({ prefix: ['app'], options: { '--filter': 'a=b' } });
  expect(matchCommand(['app', '--filter=a=b'], required)).toBe(true);
});

test('options reports the recorded value when it differs', () => {
  const required = match({ prefix: ['app'], options: { '--env': 'prod' } });
  expect(compareCommandMatch(['app', '--env=dev'], required).differences).toStrictEqual([
    {
      kind: 'option',
      expected: '--env prod',
      observed: '--env dev',
      explanation: 'Expected "--env" to have value "prod"; recorded "dev".',
    },
  ]);
  expect(compareCommandMatch(['app'], required).differences).toStrictEqual([
    {
      kind: 'option',
      expected: '--env prod',
      observed: null,
      explanation: 'Required option "--env" with value "prod" was not recorded.',
    },
  ]);
});

test('flags and options after the -- end marker are not command options', () => {
  const flag = match({ prefix: ['app', 'run'], flags: ['--json'] });
  expect(matchCommand(['app', 'run', '--', '--json'], flag)).toBe(false);
  expect(matchCommand(['app', 'run', '--json', '--', 'x'], flag)).toBe(true);
  const option = match({ prefix: ['app', 'run'], options: { '--env': 'prod' } });
  expect(matchCommand(['app', 'run', '--', '--env', 'prod'], option)).toBe(false);
  expect(matchCommand(['app', 'run', '--', '--env=prod'], option)).toBe(false);
});

test('the first matching alternative wins; otherwise the closest one is reported', () => {
  const required = {
    any_of: [{ prefix: ['a', 'b'], flags: ['--x', '--y'] }, { prefix: ['a', 'c'] }],
  };
  expect(compareCommandMatch(['a', 'c'], required)).toStrictEqual({
    matched: true,
    alternative: 1,
    differences: [],
  });
  expect(compareCommandMatch(['a', 'b'], required)).toStrictEqual({
    matched: false,
    alternative: 1,
    differences: [
      {
        kind: 'prefix',
        expected: 'c',
        observed: 'b',
        explanation: 'Expected command word 2 to be "c"; recorded "b".',
      },
    ],
  });
});

test('a null command word never matches a literal word or an option', () => {
  const required = match({ prefix: ['app'], options: { '--env': 'prod' } });
  expect(matchCommand(['app', null, '--env=prod'], required)).toBe(true);
  expect(matchCommand([null, '--env=prod'], required)).toBe(false);
  expect(matchCommand(['app', null], required)).toBe(false);
});
