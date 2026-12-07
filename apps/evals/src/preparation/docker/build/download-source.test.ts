import { createHash } from 'node:crypto';
import { beforeEach, expect, test, vi } from 'vitest';
import type { downloadHostedExecutable } from '../../sources/native-executable/download/download.ts';

type Real = { downloadHostedExecutable: typeof downloadHostedExecutable };
const downloadModule = '../../sources/native-executable/download/download.ts';
const host = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock('../../sources/native-executable/download/download.ts', () => ({
  downloadHostedExecutable: host.download,
}));

const { fetchBuilderDownloadSource } = await import('./download-source.ts');

const elf = () => {
  const bytes = Buffer.alloc(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeUInt16LE(2, 16); // ET_EXEC
  bytes.writeUInt16LE(183, 18); // EM_AARCH64
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  return bytes;
};
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const signal = new AbortController().signal;
const url = 'https://example.test/mytool';

beforeEach(() => {
  host.download.mockReset();
});

test('a good download is verified and returned for installation', async () => {
  const body = elf();
  host.download.mockResolvedValue(body);
  await expect(
    fetchBuilderDownloadSource({ url, sha256: sha(body) }, 'linux/arm64', signal),
  ).resolves.toStrictEqual({ body });
  expect(host.download).toHaveBeenCalledWith(url, signal);
});

test('a checksum mismatch is rejected before the bytes are inspected', async () => {
  host.download.mockResolvedValue(Buffer.from('not an executable at all'));
  await expect(
    fetchBuilderDownloadSource({ url, sha256: 'b'.repeat(64) }, 'linux/arm64', signal),
  ).rejects.toMatchObject({
    name: 'PreparationPodError',
    code: 'PREPARATION_DOWNLOAD_CHECKSUM_MISMATCH',
  });
});

test('a download that fails the platform check is rejected after the checksum passes', async () => {
  const body = elf();
  host.download.mockResolvedValue(body);
  await expect(
    fetchBuilderDownloadSource({ url, sha256: sha(body) }, 'linux/amd64', signal),
  ).rejects.toMatchObject({ code: 'PREPARATION_DOWNLOAD_INVALID' });
});

test.each([
  'http://example.test/mytool',
  'https://user:secret@example.test/mytool',
  'https://169.254.169.254/mytool',
  'https://127.0.0.1/mytool',
])('the real fetch refuses %s without touching the network', async (unsafe) => {
  const real = await vi.importActual<Real>(downloadModule);
  host.download.mockImplementation(real.downloadHostedExecutable);
  await expect(
    fetchBuilderDownloadSource({ url: unsafe, sha256: 'c'.repeat(64) }, 'linux/arm64', signal),
  ).rejects.toMatchObject({ code: 'PREPARATION_DOWNLOAD_FAILED' });
});
