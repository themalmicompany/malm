import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  platformBuildSchema,
  serverImagesSchema,
  type ServerImages,
} from '../src/server/server-images.schema.ts';

/** Merge the per-architecture build outputs into one validated `server-images.json` value. */
export const mergeServerImages = (
  version: string,
  commit: string,
  builds: readonly unknown[],
): ServerImages => {
  const platforms: Record<string, unknown> = {};
  for (const build of builds) {
    const { platform, ...images } = platformBuildSchema.parse(build);
    if (platform in platforms) {
      throw new Error(`Two builds were given for ${platform}.`);
    }
    platforms[platform] = images;
  }
  return serverImagesSchema.parse({ schema_version: 1, version, commit, platforms });
};

const readJson = async (path: string): Promise<unknown> => {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
  return parsed;
};

const main = async (): Promise<void> => {
  const { values, positionals } = parseArgs({
    options: {
      version: { type: 'string' },
      commit: { type: 'string' },
      output: { type: 'string' },
    },
    allowPositionals: true,
  });
  if (!values.version || !values.commit || !values.output) {
    throw new Error('Pass --version, --commit and --output.');
  }
  const builds = await Promise.all(positionals.map(async (path) => readJson(path)));
  const merged = mergeServerImages(values.version, values.commit, builds);
  await writeFile(values.output, `${JSON.stringify(merged, null, 2)}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
