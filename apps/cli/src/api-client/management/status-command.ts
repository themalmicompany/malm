import type { Command } from 'commander';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../account.schema.ts';
import { inspectSkills } from './lifecycle.ts';
import { managementOptionsSchema } from './lifecycle.schema.ts';
import { printResult, shellArgument, type OutputMode } from '../../presentation.ts';

type StatusResult = Awaited<ReturnType<typeof inspectSkills>>;
type Field = [string, string];

const configurationErrorFields = ({ configuration }: StatusResult): Field[] =>
  configuration.error_code && configuration.status === 'invalid'
    ? [
        ['Config error', configuration.error_code],
        [
          'Validation',
          JSON.stringify(
            configuration.validation?.details?.['fields'] ?? configuration.validation?.message,
          ),
        ],
      ]
    : [];

const lastSyncText = (result: StatusResult) => {
  const last = result.last_synchronization;
  if (last) {
    return `Revision ${String(last.revision)}; ${last.matches_local_configuration ? 'configuration matches' : 'configuration changed'}; cloud not rechecked`;
  }
  return result.receipt_error ? 'Receipt unavailable' : 'No local receipt';
};

const pendingFields = ({ pending_synchronization: pending }: StatusResult): Field[] =>
  pending ? [['Pending setup', pending.evaluation_id ?? 'Creation outcome uncertain']] : [];

const statusFields = (result: StatusResult): Field[] => [
  ['Skills', result.skills.status],
  ['Configuration', `${result.configuration.status}: ${result.configuration.path}`],
  ...configurationErrorFields(result),
  ['Last sync', lastSyncText(result)],
  ...pendingFields(result),
  ['API access', 'Not checked'],
  ['Input bytes', 'Not rechecked'],
  ['Execution', 'Not checked'],
];

const command = (argv: string[]) => argv.map(shellArgument).join(' ');

const statusNext = (result: StatusResult) => {
  const setup =
    result.account_setup &&
    result.configuration.status === 'valid' &&
    !result.pending_synchronization
      ? `\n${result.account_setup.instructions}`
      : '';
  const next = result.next_action ? `\nNext: ${command(result.next_action.argv)}.` : '';
  const after = result.setup_action
    ? `\nAfter access is verified: ${command(result.setup_action.argv)}.`
    : '';
  return `${result.next}${setup}${next}${after}`;
};

export const registerStatusCommand = (
  program: Command,
  {
    options,
    mode,
    packageRoot,
  }: {
    options: () => z.infer<typeof accountOptionsSchema>;
    mode: () => OutputMode;
    packageRoot: string;
  },
) => {
  program
    .command('status')
    .description('Inspect local Skills, configuration and last synchronization; no server checks')
    .option(
      '--config <file>',
      'Configuration relative to the project directory (default: eval.json)',
    )
    .option('--project-dir <directory>', 'Project directory to inspect')
    .action(async (raw: z.input<typeof managementOptionsSchema>) => {
      const query = managementOptionsSchema.parse(raw);
      const result = await inspectSkills(
        query.projectDir ?? process.cwd(),
        packageRoot,
        query.config,
        {
          ...options(),
          profile:
            program.getOptionValueSource('profile') === 'default' ? undefined : options().profile,
          allowLoopbackHttp: options().allowLoopbackHttp || undefined,
        },
      );
      printResult(result, mode(), {
        title: 'Local evaluation status',
        fields: statusFields(result),
        next: statusNext(result),
      });
    });
};
