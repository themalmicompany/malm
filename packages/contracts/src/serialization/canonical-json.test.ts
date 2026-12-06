import { expect, test } from 'vitest';
import { ApiError } from '../platform/api-error.ts';
import {
  canonicalJson,
  parseJson,
  sameJson,
  toJsonValue,
  type JsonValue,
} from './canonical-json.ts';
import { jsonInputSchema } from './canonical-json.schema.ts';

// These values were captured from canonicalize 2.1.0 before the FOUND-259 bump.
// They pin both the canonical bytes and the sha256 of those bytes so a
// serializer change cannot silently invalidate stored hashes. canonicalize 5
// rejects unpaired surrogates, so canonicalJson names the field with a stable code.
type CanonicalCase = {
  name: string;
  input: JsonValue;
  canonical: string;
  hash: string;
};

const cases: CanonicalCase[] = [
  {
    name: 'nested objects sort every level and keep array order',
    input: { z: 1, a: { d: [true, null], c: { b: 'x', a: 2 } }, m: [] },
    canonical: '{"a":{"c":{"a":2,"b":"x"},"d":[true,null]},"m":[],"z":1}',
    hash: 'c85fd1a7cfb22d0c8bf1cdaee11ec3fe13fa83ecde5ececca60a101eebb1d664',
  },
  {
    name: 'numeric-like keys sort as strings, not numbers',
    input: { '10': 'ten', '9': 'nine', '2': 'two', '01': 'zero-one' },
    canonical: '{"01":"zero-one","10":"ten","2":"two","9":"nine"}',
    hash: '55122572dc73f433936af9bf8b74ccb99fe0ac35d4cc6fb79092f99f5b68b2c7',
  },
  {
    name: 'non-ASCII keys sort by UTF-16 code unit',
    input: { é: 'e-acute', z: 1, ä: 2, a: 3, '😀': 4, A: 5 },
    canonical: '{"A":5,"a":3,"z":1,"ä":2,"é":"e-acute","😀":4}',
    hash: '296cf1b1d9b0e70306dfd160490cbdde2dde4e3b4595c8f843d21f559dd14e8a',
  },
  {
    name: 'astral keys sort by UTF-16 code unit, before high BMP code points',
    input: { '\ue000': 1, '\ud83d\ude00': 2, '\uff61': 3 },
    canonical: '{"\ud83d\ude00":2,"\ue000":1,"\uff61":3}',
    hash: 'a054b3b30f2b422367d4e0e5c454e25f80ca2990e35bb9afdb68962002226c2e',
  },
  {
    name: 'arrays preserve position and nested empty containers',
    input: [3, 'two', null, true, [1, 2], {}, []],
    canonical: '[3,"two",null,true,[1,2],{},[]]',
    hash: '37625c2d3a41ed13bdefbee72e447a6dc24e624ef2c4d802a59dc88bdcf22aaa',
  },
  {
    name: 'numbers use ECMAScript formatting',
    input: {
      int: 42,
      float: 3.5,
      negZero: -0,
      expLarge: 1e21,
      expSmall: 1e-7,
      largeInt: 2 ** 53,
      negative: -12.25,
    },
    canonical:
      '{"expLarge":1e+21,"expSmall":1e-7,"float":3.5,"int":42,"largeInt":9007199254740992,"negZero":0,"negative":-12.25}',
    hash: '3aeb60d51b13b6f10aa26bd279899759dec5d932e11876e84110ba5c9f5cf393',
  },
  {
    name: 'Unicode escapes and control characters',
    input: { emoji: '😀', control: '\u0000\u0001\u001f\n\t"\\', line: '\u2028\u2029' },
    canonical:
      '{"control":"\\u0000\\u0001\\u001f\\n\\t\\"\\\\","emoji":"\u{1F600}","line":"\u2028\u2029"}',
    hash: '04cb14db9436f8332b7d298f5ac49c43dee9b248450f844b3aba97b1b70670fa',
  },
  {
    name: 'empty object',
    input: {},
    canonical: '{}',
    hash: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  },
  {
    name: 'empty array',
    input: [],
    canonical: '[]',
    hash: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  },
  {
    name: 'empty string',
    input: '',
    canonical: '""',
    hash: '12ae32cb1ec02d01eda3581b127c1fee3b0dc53572ed6baf239721a03d82e126',
  },
  {
    name: 'null',
    input: null,
    canonical: 'null',
    hash: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
  },
  {
    name: 'nested empty containers',
    input: { a: {}, b: [], c: [{}, []] },
    canonical: '{"a":{},"b":[],"c":[{},[]]}',
    hash: '010b96c1533bb5ba7bcc83f5e2688860025e4c0e555490a9a1a1a7a18a32fb42',
  },
];

test.each(cases)('$name', (item) => {
  const result = canonicalJson(item.input);
  expect(Buffer.from(result.bytes).toString('utf8')).toBe(item.canonical);
  expect(result).toStrictEqual({
    bytes: Buffer.from(item.canonical, 'utf8'),
    hash: item.hash,
  });
});

test('undefined object members are dropped before serialization', () => {
  const normalized = toJsonValue({ a: undefined, b: 1 });
  expect(normalized).toStrictEqual({ b: 1 });
  expect(canonicalJson(normalized).hash).toBe(
    'eb8ed3ccb5023093b56f490a46501e88d09736687e609fdbc1c71b3df8b9ccd3',
  );
});

test('undefined array entries are rejected before serialization', () => {
  expect(() => toJsonValue([undefined, 1])).toThrow(TypeError);
});

const apiErrorOf = (run: () => unknown): ApiError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) {
      return error;
    }
    throw new Error('Expected an ApiError.', { cause: error });
  }
  throw new Error('Expected the call to throw.');
};

const unpairedSurrogateMessage = (path: string): string =>
  `Field "${path}" contains an unpaired UTF-16 surrogate; send well-formed Unicode text.`;

test.each<{ name: string; input: JsonValue; path: string }>([
  { name: 'a root string value', input: '\ud800', path: '$' },
  { name: 'a root object key', input: { '\ud800': 1 }, path: '$' },
  { name: 'a nested value', input: { a: { b: ['ok', '\ud800'] } }, path: 'a.b[1]' },
  { name: 'a nested object key', input: { a: { '\ud800': 1 } }, path: 'a' },
])('unpaired surrogate in $name is rejected with INVALID_UNICODE_STRING', ({ input, path }) => {
  const apiError = apiErrorOf(() => canonicalJson(input));
  expect({
    status: apiError.status,
    code: apiError.code,
    message: apiError.message,
  }).toStrictEqual({
    status: 400,
    code: 'INVALID_UNICODE_STRING',
    message: unpairedSurrogateMessage(path),
  });
});

test('parseJson still reads stored JSON that holds an unpaired surrogate', () => {
  expect(parseJson('{"log":"\\ud83d"}')).toStrictEqual({ log: '\ud83d' });
});

test('the reported path drops control characters and is capped', () => {
  const longKey = 'k'.repeat(300);
  expect([
    apiErrorOf(() => canonicalJson({ 'x\n\u001b[31m': ['\ud800'] })).message,
    apiErrorOf(() => canonicalJson({ [longKey]: '\ud800' })).message,
  ]).toStrictEqual([
    unpairedSurrogateMessage('x[31m[0]'),
    unpairedSurrogateMessage(`${'k'.repeat(200)}…`),
  ]);
});

class Point {
  x = 7;
}

// These values reach `toJsonValue` from untyped boundaries such as external
// responses and database rows. `jsonInputSchema.parse` is the identity schema
// those callers use, so parsing here exercises the same runtime path without a
// type assertion.
const unrepresentable: Array<{ name: string; value: () => unknown; message: string }> = [
  {
    name: 'NaN',
    value: () => Number.NaN,
    message: 'Value of type number is not valid JSON: expected a finite number',
  },
  {
    name: 'Infinity',
    value: () => Infinity,
    message: 'Value of type number is not valid JSON: expected a finite number',
  },
  {
    name: '-Infinity',
    value: () => -Infinity,
    message: 'Value of type number is not valid JSON: expected a finite number',
  },
  {
    name: 'a bigint',
    value: () => 10n,
    message: 'Value of type bigint is not valid JSON',
  },
  {
    name: 'a symbol',
    value: () => Symbol('s'),
    message: 'Value of type symbol is not valid JSON',
  },
  {
    name: 'a function',
    value: () => () => 1,
    message: 'Value of type function is not valid JSON',
  },
  {
    name: 'a Date',
    value: () => new Date(0),
    message: 'Value of type Date is not valid JSON: expected a plain object',
  },
  {
    name: 'a class instance',
    value: () => new Point(),
    message: 'Value of type Point is not valid JSON: expected a plain object',
  },
  {
    name: 'a Map',
    value: () => new Map([['a', 1]]),
    message: 'Value of type Map is not valid JSON: expected a plain object',
  },
  {
    name: 'a Set',
    value: () => new Set([1]),
    message: 'Value of type Set is not valid JSON: expected a plain object',
  },
  {
    name: 'a Uint8Array',
    value: () => new Uint8Array([1, 2]),
    message: 'Value of type Uint8Array is not valid JSON: expected a plain object',
  },
  {
    name: 'a Buffer',
    value: () => Buffer.from([1, 2]),
    message: 'Value of type Buffer is not valid JSON: expected a plain object',
  },
];

test.each(unrepresentable)('toJsonValue rejects $name at the top level', ({ value, message }) => {
  expect(() => toJsonValue(jsonInputSchema.parse(value()))).toThrow(new TypeError(message));
});

test.each(unrepresentable)(
  'toJsonValue rejects $name nested in an object',
  ({ value, message }) => {
    expect(() => toJsonValue({ nested: jsonInputSchema.parse(value()) })).toThrow(
      new TypeError(message),
    );
  },
);

test.each(unrepresentable)('toJsonValue rejects $name nested in an array', ({ value, message }) => {
  expect(() => toJsonValue([jsonInputSchema.parse(value())])).toThrow(new TypeError(message));
});

test('plain objects, null-prototype objects, arrays and finite numbers still copy', () => {
  const nullPrototype: { a: number; b: Array<boolean | null | number> } = { a: 1, b: [true, null] };
  Object.setPrototypeOf(nullPrototype, null);
  expect(toJsonValue({ a: 1, b: [true, null, -2.5] })).toStrictEqual({
    a: 1,
    b: [true, null, -2.5],
  });
  expect(toJsonValue(nullPrototype)).toStrictEqual({ a: 1, b: [true, null] });
  expect(toJsonValue([1, -0, 1e21])).toStrictEqual([1, -0, 1e21]);
});

test('sameJson compares canonical JSON regardless of key order or undefined entries', () => {
  expect(sameJson({ a: 1, b: [2] }, { b: [2], a: 1, c: undefined })).toBe(true);
  expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
});
