import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const npmIntegrityForFile = async (path: string): Promise<string> => {
  const contents = await readFile(path);
  return `sha512-${createHash('sha512').update(contents).digest('base64')}`;
};

// npm returns 404 for a few minutes after a publish while it processes the upload.
const publishedIntegrityOf = async (spec: string, retryDelayMs: number): Promise<string> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { stdout } = await exec('npm', ['view', spec, 'dist.integrity']);
      return stdout.trim();
    } catch (error) {
      const notFound = error instanceof Error && error.message.includes('E404');
      if (!notFound || attempt >= 40) {
        throw error;
      }
      process.stderr.write(`${spec} is not on npm yet; checking again (${String(attempt)}/40)\n`);
      await sleep(retryDelayMs);
    }
  }
};

export const verifyPublishedPackage = async ({
  packageName,
  version,
  tarballPath,
  retryDelayMs = 15_000,
}: {
  packageName: string;
  version: string;
  tarballPath: string;
  retryDelayMs?: number;
}): Promise<void> => {
  const publishedIntegrity = await publishedIntegrityOf(`${packageName}@${version}`, retryDelayMs);
  const localIntegrity = await npmIntegrityForFile(tarballPath);
  if (publishedIntegrity !== localIntegrity) {
    throw new Error(`Published integrity does not match ${tarballPath}`);
  }
};

const main = async (): Promise<void> => {
  const [packageName, version, tarballPath] = process.argv.slice(2);
  if (!packageName || !version || !tarballPath) {
    throw new Error('Usage: verify-published-package.ts <package> <version> <tarball>');
  }
  await verifyPublishedPackage({ packageName, version, tarballPath });
};

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  await main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
