import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const npmIntegrityForFile = async (path: string): Promise<string> => {
  const contents = await readFile(path);
  return `sha512-${createHash('sha512').update(contents).digest('base64')}`;
};

export const verifyPublishedPackage = async ({
  packageName,
  version,
  tarballPath,
}: {
  packageName: string;
  version: string;
  tarballPath: string;
}): Promise<void> => {
  const { stdout } = await exec('npm', ['view', `${packageName}@${version}`, 'dist.integrity']);
  const publishedIntegrity = stdout.trim();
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
