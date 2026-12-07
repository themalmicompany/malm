import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { serverError } from './failures.ts';

const isFile = (path: string): Promise<boolean> =>
  stat(path)
    .then((entry) => entry.isFile())
    .catch(() => false);

const sourceMarkers = ['charts/malm/Chart.yaml', 'apps/api/Dockerfile'];

const missingMarkers = async (directory: string): Promise<string[]> => {
  const present = await Promise.all(sourceMarkers.map((path) => isFile(join(directory, path))));
  return sourceMarkers.filter((_path, index) => !present[index]);
};

/** A Malm source checkout has both the chart and the API Dockerfile. */
export const isServerSource = async (directory: string): Promise<boolean> =>
  (await missingMarkers(directory)).length === 0;

/** A folder with the CLI package is a Malm repo, even a stale one without the markers. */
const isMalmRepo = (directory: string): Promise<boolean> =>
  isFile(join(directory, 'apps/cli/package.json'));

/** Walk from `start` to the filesystem root, returning the nearest matching folder. */
export const findServerSource = async (
  start: string,
  matches: (directory: string) => Promise<boolean> = isServerSource,
): Promise<string | undefined> => {
  let directory = resolve(start);
  for (;;) {
    if (await matches(directory)) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
};

/** Both startup and reset need a checkout before mutating the local release. */
export const requireServerSource = async (
  explicit: string | undefined,
  start: string = process.cwd(),
): Promise<string> => {
  const source = explicit ? resolve(explicit) : await findServerSource(start);
  if (!source || (explicit && !(await isServerSource(source)))) {
    const stale = explicit ? source : await findServerSource(start, isMalmRepo);
    if (stale && (await isMalmRepo(stale))) {
      throw serverError(
        'SOURCE_NOT_FOUND',
        `${stale} looks like a Malm repository but is missing ${(await missingMarkers(stale)).join(' and ')}.`,
        'Re-clone the repository (git clone https://github.com/themalmicompany/malm.git): its history was rewritten for 0.1.0, so git pull cannot update an older clone.',
      );
    }
    throw serverError(
      'SOURCE_NOT_FOUND',
      explicit
        ? `No Malm source checkout was found at ${explicit}.`
        : 'No Malm source checkout was found above the current directory.',
      'Clone the repository (git clone https://github.com/themalmicompany/malm.git) and pass --source <checkout>, or run the command from inside it.',
    );
  }
  return source;
};

const localRuntimeInputs = [
  'apps/api/scripts/build-local-artifacts.sh',
  'apps/api/scripts/build-local-runtime.sh',
  'apps/api/scripts/local-artifacts.Dockerfile',
  'infra/images/local-runtime-images.ts',
  'infra/images/runtime-images.ts',
  'infra/images/runtime_images.py',
  'infra/images/publish-local-runtime-images.py',
];

export const requireLocalRuntimeSource = async (source: string): Promise<void> => {
  const present = await Promise.all(localRuntimeInputs.map((path) => isFile(join(source, path))));
  const missing = localRuntimeInputs.filter((_path, index) => !present[index]);
  if (missing.length > 0) {
    throw serverError(
      'SOURCE_NOT_FOUND',
      `The Malm source checkout is missing inputs for the local runtime catalog: ${missing.join(', ')}.`,
      'Update the Malm repository and retry with --source <checkout>.',
    );
  }
};
