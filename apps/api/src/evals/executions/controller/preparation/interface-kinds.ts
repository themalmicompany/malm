import type { EvalConfig } from '@malm/eval-contracts';

// The one list of interface kinds the isolated builder prepares; admission and the builder both read it.
export const BUILDER_INTERFACE_KINDS: readonly EvalConfig['interface']['kind'][] = [
  'cli',
  'mcp-http',
  'mcp-stdio',
  'plugin',
];
