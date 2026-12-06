import type {
  CliMatch,
  CliMatchAlternative,
  CommandMatchComparison,
  CommandMatchDifference,
} from './match-command.schema.ts';

export type { CliMatch, CommandMatchComparison } from './match-command.schema.ts';

const optionValue = (args: (string | null)[], option: string): string | null => {
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (current?.startsWith(`${option}=`)) {
      return current.slice(option.length + 1);
    }
    if (current === option) {
      return args[index + 1] ?? null;
    }
  }
  return null;
};

const compareAlternative = (
  command: (string | null)[],
  alternative: CliMatchAlternative,
  alternativeIndex: number,
): CommandMatchComparison => {
  const differences: CommandMatchDifference[] = [];
  for (const [index, expected] of alternative.prefix.entries()) {
    const observed = command[index] ?? null;
    if (observed !== expected) {
      differences.push({
        kind: 'prefix',
        expected,
        observed,
        explanation: `Expected command word ${String(index + 1)} to be ${JSON.stringify(expected)}; recorded ${observed === null ? 'no value' : JSON.stringify(observed)}.`,
      });
    }
  }
  const args = command.slice(alternative.prefix.length);
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  for (const flag of alternative.flags ?? []) {
    if (!options.includes(flag)) {
      differences.push({
        kind: 'flag',
        expected: flag,
        observed: null,
        explanation: `Required flag ${JSON.stringify(flag)} was not recorded.`,
      });
    }
  }
  for (const [option, expected] of Object.entries(alternative.options ?? {})) {
    const observed = optionValue(options, option);
    if (observed !== expected) {
      differences.push({
        kind: 'option',
        expected: `${option} ${expected}`,
        observed: observed === null ? null : `${option} ${observed}`,
        explanation:
          observed === null
            ? `Required option ${JSON.stringify(option)} with value ${JSON.stringify(expected)} was not recorded.`
            : `Expected ${JSON.stringify(option)} to have value ${JSON.stringify(expected)}; recorded ${JSON.stringify(observed)}.`,
      });
    }
  }
  return { matched: differences.length === 0, alternative: alternativeIndex, differences };
};

/** Compare literal command words plus required long flags/options before the end-of-options marker. */
export const compareCommandMatch = (
  command: (string | null)[],
  match: CliMatch,
): CommandMatchComparison => {
  const comparisons = match.any_of.map((alternative, index) =>
    compareAlternative(command, alternative, index),
  );
  return (
    comparisons.find((comparison) => comparison.matched) ??
    comparisons.toSorted(
      (left, right) => left.differences.length - right.differences.length,
    )[0] ?? {
      matched: false,
      alternative: 0,
      differences: [],
    }
  );
};

export const matchCommand = (command: (string | null)[], match: CliMatch): boolean =>
  compareCommandMatch(command, match).matched;
