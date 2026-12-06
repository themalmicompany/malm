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
