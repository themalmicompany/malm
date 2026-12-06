import { expect, test } from 'vitest';
import { withRequests } from './budget.ts';

const a = '00000000-0000-4000-8000-00000000000a';
const b = '00000000-0000-4000-8000-00000000000b';
const allocation = { id: '00000000-0000-4000-8000-0000000000aa', state: 'active' as const };
const budget = {
  calls: 3,
  tokens: 120,
  last_request_sha256: 'f'.repeat(64),
  allocation,
  in_flight: { id: a, state: 'dispatched' as const, requests: { [a]: 'dispatched' as const } },
};

test('the remaining requests keep every other budget field and prefer an uncertain request', () => {
  expect(withRequests(budget, { [a]: 'dispatched', [b]: 'uncertain' })).toStrictEqual({
    calls: 3,
    tokens: 120,
    last_request_sha256: 'f'.repeat(64),
    allocation,
    in_flight: { id: b, state: 'uncertain', requests: { [a]: 'dispatched', [b]: 'uncertain' } },
  });
});

test('settling the last request removes in_flight and leaves the input untouched', () => {
  expect(withRequests(budget, {})).toStrictEqual({
    calls: 3,
    tokens: 120,
    last_request_sha256: 'f'.repeat(64),
    allocation,
  });
  expect(budget.in_flight).toStrictEqual({
    id: a,
    state: 'dispatched',
    requests: { [a]: 'dispatched' },
  });
});

test('without an uncertain request the first request is in flight', () => {
  expect(withRequests(budget, { [a]: 'dispatched', [b]: 'dispatched' })).toStrictEqual({
    calls: 3,
    tokens: 120,
    last_request_sha256: 'f'.repeat(64),
    allocation,
    in_flight: { id: a, state: 'dispatched', requests: { [a]: 'dispatched', [b]: 'dispatched' } },
  });
});

test('a budget with nothing in flight gains the new request', () => {
  const idle = { calls: 3, tokens: 120, last_request_sha256: 'f'.repeat(64), allocation };
  expect(withRequests(idle, { [b]: 'dispatched' })).toStrictEqual({
    calls: 3,
    tokens: 120,
    last_request_sha256: 'f'.repeat(64),
    allocation,
    in_flight: { id: b, state: 'dispatched', requests: { [b]: 'dispatched' } },
  });
});
