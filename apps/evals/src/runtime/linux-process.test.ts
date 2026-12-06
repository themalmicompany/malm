import { beforeEach, expect, test, vi } from 'vitest';

const files = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock('node:fs/promises', () => files);
import { processIdentity, processStillRunning } from './linux-process.ts';

const boot = '10000000-0000-4000-8000-000000000001';
const stat = (ticks: string) => {
  const fields = Array<string>(20).fill('0');
  fields[0] = 'S';
  fields[19] = ticks;
  return `42 (process with spaces) ${fields.join(' ')}`;
};

beforeEach(() => {
  files.readFile.mockReset();
});

test('identity uses the shared schema and reads start time after the process name', async () => {
  files.readFile.mockResolvedValueOnce(stat('900')).mockResolvedValueOnce(`${boot}\n`);
  expect(await processIdentity()).toStrictEqual({
    boot_id: boot,
    pid: process.pid,
    start_ticks: '900',
  });
  files.readFile.mockResolvedValueOnce(stat('900')).mockResolvedValueOnce('invalid-boot');
  await expect(processIdentity()).rejects.toThrow();
});

test('reboot, PID reuse and disappearance do not prove an old owner is alive', async () => {
  const identity = { boot_id: boot, pid: 42, start_ticks: '900' };
  files.readFile.mockResolvedValueOnce('different-boot');
  expect(await processStillRunning(identity)).toBe(false);
  files.readFile.mockResolvedValueOnce(boot).mockResolvedValueOnce(stat('901'));
  expect(await processStillRunning(identity)).toBe(false);
  files.readFile
    .mockResolvedValueOnce(boot)
    .mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
  expect(await processStillRunning(identity)).toBe(false);
  files.readFile.mockResolvedValueOnce(boot).mockResolvedValueOnce(stat('900'));
  expect(await processStillRunning(identity)).toBe(true);
});

test('unreadable process state remains unknown rather than falsely stopped', async () => {
  files.readFile
    .mockResolvedValueOnce(boot)
    .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
  await expect(
    processStillRunning({ boot_id: boot, pid: 42, start_ticks: '900' }),
  ).rejects.toMatchObject({ code: 'EACCES' });
});
