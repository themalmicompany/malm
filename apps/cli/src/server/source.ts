import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { serverError } from './failures.ts';

const isFile = (path: string): Promise<boolean> =>
  stat(path)
    .then((entry) => entry.isFile())
    .catch(() => false);

/** A Malm source checkout has both the chart and the API Dockerfile. */
export const isServerSource = async (directory: string): Promise<boolean> => {
  const [chart, dockerfile] = await Promise.all([
    isFile(join(directory, 'charts/malm/Chart.yaml')),
    isFile(join(directory, 'apps/api/Dockerfile')),
  ]);
  return chart && dockerfile;
};

/** Walk from `start` to the filesystem root, returning the nearest checkout. */
export const findServerSource = async (start: string): Promise<string | undefined> => {
  let directory = resolve(start);
  for (;;) {
    if (await isServerSource(directory)) {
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
