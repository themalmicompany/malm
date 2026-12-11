import { resolve } from 'node:path';
import type { Command } from 'commander';
import type { z } from 'zod';
import { CliError } from '../../errors.ts';
import { accountOptionArguments } from '../account.ts';
import { printProgress, printResult, shellArgument, type OutputMode } from '../../presentation.ts';
import { setupAfterSkillRepair, skillsInstalledNotice } from '../management/lifecycle.ts';
import { initializeEvaluation } from './setup/initialize.ts';
import { setupEvaluation } from './setup/setup.ts';
import { setupOptionsSchema } from './setup/setup.schema.ts';
import type { EvaluationCommandContext } from './command-context.ts';

const evalJsonReference = 'https://docs.malmhq.com/reference/eval-json.md';

const printInitializedDraft = (
  draft: Awaited<ReturnType<typeof initializeEvaluation>>,
  mode: OutputMode,
) => {
  printProgress(mode, skillsInstalledNotice);
  printResult(draft, mode, {
    title: 'Local evaluation draft created',
    fields: [
      ['Configuration', draft.config_path],
      ['Server access', 'Not checked'],
      ['Execution', 'Not submitted'],
    ],
    next: [
      ...draft.review,
      draft.account_setup.instructions,
      ...(draft.next_action
        ? [`Verify access: ${draft.next_action.argv.map(shellArgument).join(' ')}.`]
        : []),
      `Next: restart your agent so it loads the new Skills, then ask it to use the malm-eval-setup Skill to finish eval.json (reference: ${evalJsonReference}).`,
      `After access is verified and the draft is reviewed: ${draft.setup_action.argv.map(shellArgument).join(' ')}.`,
    ].join('\n'),
  });
};

const synchronize = async (
  query: z.input<typeof setupOptionsSchema>,
  { account, mode, packageRoot }: EvaluationCommandContext,
) => {
  const result = await setupAfterSkillRepair(
    packageRoot,
    resolve(query.config ?? 'eval.json'),
    () => setupEvaluation(account(), query, mode() === 'human'),
    account(),
  );
  printProgress(mode(), skillsInstalledNotice);
  printResult(result, mode(), {
    title: 'Configuration and inputs synchronized',
    fields: [
      ['Evaluation', result.evaluation_id],
      ['Revision', String(result.revision)],
      ['Inputs', String(result.files.length)],
      ...(result.connection_requirements
        ? [
            [
              'Connections',
              result.connection_requirements
                .map((item) => `${item.name}: ${item.check_status}`)
                .join('; '),
            ] as const,
          ]
        : []),
    ],
    next: `${result.starter_placeholders ? 'eval.json still has the starter placeholders (the "Replace this prompt" text, your-tool). Replace them with your own task and tool, then run malm eval setup again.\n' : ''}Preview with ${['malm', ...(await accountOptionArguments(account())), 'eval', 'execute', '--evaluation', result.evaluation_id, '--dry-run'].map(shellArgument).join(' ')}. Live model access and capacity are not verified by setup.`,
  });
};

export const registerEvaluationSetup = (
  evaluations: Command,
  context: EvaluationCommandContext,
) => {
  evaluations
    .command('setup')
    .description('Create a local starter or synchronize reviewed configuration and explicit inputs')
    .option(
      '--init',
      'Create an offline starter template and project Skills; never overwrite or upload',
    )
    .option(
      '--interface <kind>',
      'With --init: starter interface, cli or mcp-http (default mcp-http)',
    )
    .option('--source <source>', 'With --init --interface cli: npm:<package>@<exact-version>')
    .option(
      '--command <name>',
      'With --init --interface cli: the executable the package installs (default: package name)',
    )
    .option('--url <url>', 'With --init --interface mcp-http: the remote MCP server URL')
    .option(
      '--config <file>',
      'Configuration file (default: ./eval.json); its name is authoritative',
    )
    .option(
      '--input <path>',
      'Input-relative file to upload; repeat for each file',
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      '--input-manifest <file>',
      'JSON file with {files: [...]}; entries are relative to eval.json, manifest path to cwd',
    )
    .option(
      '--refresh-connections',
      'Explicitly bind the draft to current versions of its named connections',
    )
    .option('--evaluation <id>', 'Update this server evaluation or recover an uncertain creation')
    .option('--resume', 'Resume the original unfinished setup with unchanged inputs')
    .action(async (query: z.input<typeof setupOptionsSchema>) => {
      const parsed = setupOptionsSchema.safeParse(query);
      if (!parsed.success) {
        throw new CliError({
          code: 'SETUP_OPTIONS_INVALID',
          message: parsed.error.issues.map((issue) => issue.message).join(' '),
          hint: 'Run malm eval setup --help and choose initialization or synchronization.',
        });
      }
      const options = parsed.data;
      if (options.init) {
        const draft = await initializeEvaluation(context.packageRoot, options.config, {
          ...context.account(),
          interface: options.interface,
          source: options.source,
          command: options.command,
          url: options.url,
        });
        printInitializedDraft(draft, context.mode());
        return;
      }
      await synchronize(query, context);
    });
};
