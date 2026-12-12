/**
 * The canary evals the shared suite drives: one passing, one failing and one MCP
 * trial, all on Claude Code because the suite holds only the Anthropic model key.
 * The suite copies each `eval.json` into its run directory so setup never writes
 * a lock file into the checkout.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseJson } from '@malm/contracts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';
import type { z } from 'zod';

type SuiteEvalConfig = z.infer<typeof evaluationSetupConfigSchema>;

export type SuiteEvalPick = {
  readonly check: 'passing' | 'failing' | 'mcp';
  readonly name: string;
  readonly agentKind: 'claude';
  readonly interfaceKind: 'cli' | 'mcp-stdio';
  readonly expectedResultsExit: 0 | 2;
};

export const suiteEvals: readonly SuiteEvalPick[] = [
  {
    check: 'passing',
    name: 'claude-cli-npm',
    agentKind: 'claude',
    interfaceKind: 'cli',
    expectedResultsExit: 0,
  },
  {
    check: 'failing',
    name: 'claude-fail-call-limit',
    agentKind: 'claude',
    interfaceKind: 'cli',
    expectedResultsExit: 2,
  },
  {
    check: 'mcp',
    name: 'claude-mcp-stdio-npm',
    agentKind: 'claude',
    interfaceKind: 'mcp-stdio',
    expectedResultsExit: 0,
  },
];

export type LoadedEval = {
  readonly pick: SuiteEvalPick;
  readonly source: string;
  readonly text: string;
  readonly config: SuiteEvalConfig;
};

const describeEvalMismatch = (pick: SuiteEvalPick, problem: string) =>
  `${pick.name}: ${problem}. The shared suite starts from the canary evals; update tests/acceptance/sandbox-suite/evals.ts with the canary change.`;

const hasOneAgent = (pick: SuiteEvalPick, config: SuiteEvalConfig) =>
  config.agents.length === 1 && config.agents[0]?.kind === pick.agentKind;
const hasOneTrial = (config: SuiteEvalConfig) =>
  config.settings.concurrency === 1 && config.settings.repetitions === 1;

const evalProblem = (pick: SuiteEvalPick, config: SuiteEvalConfig): string | null => {
  if (!hasOneAgent(pick, config)) {
    return `expected one ${pick.agentKind} agent`;
  }
  if (config.interface.kind !== pick.interfaceKind) {
    return `expected interface kind ${pick.interfaceKind}`;
  }
  if (!hasOneTrial(config)) {
    return 'expected one trial with concurrency 1';
  }
  if (config.source?.kind === 'local') {
    return 'local sources need their sibling files, which the suite does not copy';
  }
  return null;
};

export const checkSuiteEval = (pick: SuiteEvalPick, config: SuiteEvalConfig): void => {
  const problem = evalProblem(pick, config);
  if (problem !== null) {
    throw new Error(describeEvalMismatch(pick, problem));
  }
};

const loadSuiteEval = async (canaryDirectory: string, pick: SuiteEvalPick): Promise<LoadedEval> => {
  const source = join(canaryDirectory, pick.name, 'eval.json');
  const text = await readFile(source, 'utf8');
  const config = evaluationSetupConfigSchema.parse(parseJson(text));
  checkSuiteEval(pick, config);
  return { pick, source, text, config };
};

export const loadSuiteEvals = async (canaryDirectory: string): Promise<readonly LoadedEval[]> => {
  const loaded: LoadedEval[] = [];
  for (const pick of suiteEvals) {
    loaded.push(await loadSuiteEval(canaryDirectory, pick));
  }
  return loaded;
};
