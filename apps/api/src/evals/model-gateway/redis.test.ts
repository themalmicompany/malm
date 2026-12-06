import { expect, test } from 'vitest';
import { issuedAfterRedisBoot } from './redis.ts';

// Redis booted at 100.9 s, so it reports start time 100. At server time 101.05 s its uptime is 1,
// and server time - uptime is 100.05: before the boot.
const serverTimeUsec = 101_050_000;
const uptimeSeconds = 1;

test('grants issued before a Redis boot are refused, including just before it', () => {
  // One second before the boot, then just before it: the old rule accepted the second one.
  expect(issuedAfterRedisBoot(99.9, serverTimeUsec, uptimeSeconds)).toBe(false);
  expect(issuedAfterRedisBoot(100.89, serverTimeUsec, uptimeSeconds)).toBe(false);
});

test('the boundary fails closed: a grant at the margin is refused', () => {
  // server time - uptime + 1.1 = 101.15; a grant at exactly that instant is not fresh.
  expect(issuedAfterRedisBoot(101.15, serverTimeUsec, uptimeSeconds)).toBe(false);
  // One microsecond later the grant is fresh; the old rule also accepted it, so the margin is pinned.
  expect(issuedAfterRedisBoot(101.150001, serverTimeUsec, uptimeSeconds)).toBe(true);
});

test('a grant issued clearly after the boot is fresh', () => {
  // At server time 103.0 s the same Redis reports uptime 3; the margin ends at 101.1.
  expect(issuedAfterRedisBoot(102.5, 103_000_000, 3)).toBe(true);
});
