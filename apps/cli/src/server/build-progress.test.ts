import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { trackBuild } from './build-progress.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('announces the count, then each step with its position and elapsed time', async () => {
  const lines: string[] = [];
  const step = trackBuild(9, (line) => lines.push(line));
  const first = step('malm-api', 1, () => vi.advanceTimersByTimeAsync(5_000));
  await first;
  await step('runtime tool, agent runtime and 3 reviewer images', 5, () =>
    vi.advanceTimersByTimeAsync(161_000),
  );
  expect(lines).toStrictEqual([
    'First build compiles 9 images from source; this can take 15–25 minutes. Later runs reuse the cache.',
    'Build: image 1/9 malm-api…',
    'Build: image 1/9 malm-api… done in 5s',
    'Build: images 2-6/9 runtime tool, agent runtime and 3 reviewer images…',
    '…still building runtime tool, agent runtime and 3 reviewer images (1m00s)',
    '…still building runtime tool, agent runtime and 3 reviewer images (2m00s)',
    'Build: images 2-6/9 runtime tool, agent runtime and 3 reviewer images… done in 2m41s',
  ]);
});

test('stops the heartbeat after a step finishes or fails', async () => {
  const lines: string[] = [];
  const step = trackBuild(2, (line) => lines.push(line));
  await step('one', 1, () => Promise.resolve());
  await expect(
    step('two', 1, async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      throw new Error('boom');
    }),
  ).rejects.toThrow('boom');
  const before = lines.length;
  await vi.advanceTimersByTimeAsync(300_000);
  expect(lines).toHaveLength(before);
  expect(vi.getTimerCount()).toBe(0);
});
