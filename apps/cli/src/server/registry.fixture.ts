import { k3dImage } from './images.ts';

export const registryCreateBinds = (calls: string[][]): string[] => {
  const create = calls.findLast((argv) => {
    const subcommand = argv.indexOf(k3dImage) + 1;
    return subcommand > 0 && argv[subcommand] === 'registry' && argv[subcommand + 1] === 'create';
  });
  if (create === undefined) {
    return [];
  }
  const args = create.slice(create.indexOf(k3dImage) + 3);
  return args.filter((_, index) => args[index - 1] === '--volume');
};

let importedImage: string | undefined;

/** A node-side `ctr images tag` loads the image like an import does. */
const recordNodeTag = (argv: string[]) => {
  if (argv[0] === 'docker' && argv[1] === 'exec' && argv[3] === 'ctr' && argv[7] === 'tag') {
    importedImage = argv[10]?.replace(/^docker\.io\//u, '');
  }
};

/** Answers `crictl images` on every node with the image the last k3d import loaded. */
export const nodeImageListing = (argv: string[]): string | undefined => {
  const subcommand = argv.indexOf(k3dImage) + 1;
  if (subcommand > 0 && argv[subcommand] === 'image' && argv[subcommand + 1] === 'import') {
    importedImage = argv[subcommand + 2];
  }
  recordNodeTag(argv);
  if (argv[0] !== 'docker' || argv[1] !== 'exec' || argv[3] !== 'crictl') {
    return undefined;
  }
  return JSON.stringify({
    images: [{ repoTags: importedImage ? [`docker.io/${importedImage}`] : [] }],
  });
};
