import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import type { z } from 'zod';
import type { accountOptionsSchema } from '../account.schema.ts';
import { inspectSkills } from './lifecycle.ts';
import { managementOptionsSchema } from './lifecycle.schema.ts';
import { printResult, shellArgument, type OutputMode } from '../../presentation.ts';
import { hasStarterPlaceholders } from '../evals/setup/starter.ts';
import { whoAmI } from '../account.ts';
import { CliError } from '../../errors.ts';
import type { ServerState } from '../../server/server.schema.ts';
import { readK3dServerState, readServerState } from '../../server/state.ts';
import { readyLocalServerOrigin } from '../origin.ts';

/** Keep equal to `engines.node` in apps/cli/package.json. */
const minimumNode = [22, 14] as const;

/** Whether this CLI can reach the selected server signed in; a failure keeps its code, hint and next_action. */
const signInStatus = async (account: z.infer<typeof accountOptionsSchema>) => {
  try {
    const { profile, origin, organization } = await whoAmI(account);
    return { status: 'signed_in' as const, profile, origin, organization };
  } catch (error) {
    if (!(error instanceof CliError)) {
      throw error;
    }
    return {
      status: 'failed' as const,
      code: error.code,
      hint: error.hint,
      next_action: error.details?.['next_action'] ?? null,
    };
  }
};

const runtimeStatus = () => {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const [needMajor, needMinor] = minimumNode;
  return {
    node: process.versions.node,
    required: `>=${minimumNode.join('.')}`,
    supported: major > needMajor || (major === needMajor && minor >= needMinor),
  };
};

/**
 * The local inspection ends a valid configuration with "verify access with whoami";
 * once the sign-in check passed, the next step is the setup it was waiting for.
 */
const withoutWhoamiStep = (
  local: Awaited<ReturnType<typeof inspectSkills>>,
  api_access: Awaited<ReturnType<typeof signInStatus>>,
) =>
  api_access.status === 'signed_in' && local.next_action?.argv.at(-1) === 'whoami'
    ? {
        ...local,
        api_access,
        next: 'Review the configuration and inputs before synchronization or preview. Status has not checked input bytes or the cloud revision.',
        next_action: local.setup_action,
        setup_action: null,
        account_setup: null,
      }
    : { ...local, api_access };

const upStep = (cwd: string) => ({
  next: 'No Malm server is set up. Ask the person to run malm server up in their own terminal; it starts the local server and signs this CLI in. The agent must never run it.',
  next_action: { argv: ['malm', 'server', 'up'], cwd },
});

const providerStep = (cwd: string) => ({
  next: 'Signed in, but no AI provider is set up. Ask the person to run malm ai-providers add <provider>: they supply the key, and the agent must never handle the key. After that, run malm status again; a project without eval.json then starts with malm eval setup --init.',
  next_action: { argv: ['malm', 'ai-providers', 'add', '<provider>'], cwd },
});

/** A Compose server keeps model keys as `model` secrets, not in the removed model gateway. */
const modelSecretStep = (cwd: string) => ({
  next: 'Signed in, but no model key is set up. Ask the person to run malm secrets add <provider> --use model --from-env <VARIABLE>: they supply the key, and the agent must never handle it. After that, run malm status again; a project without eval.json then starts with malm eval setup --init.',
  next_action: {
    argv: ['malm', 'secrets', 'add', '<provider>', '--use', 'model', '--from-env', '<VARIABLE>'],
    cwd,
  },
});

/** The model key a Compose server still needs, or the gateway key a Kubernetes server needs. */
const modelStep = async (state: ServerState | undefined, cwd: string) => {
  if (state?.runtime === 'compose') {
    return modelSecretStep(cwd);
  }
  // model_gateway_address is set when a provider is added and cleared when the last is removed.
  return (await readK3dServerState())?.model_gateway_address === undefined
    ? providerStep(cwd)
    : null;
};

/**
 * Before any evaluation step, the local server comes first: `malm server up` starts it and
 * signs the CLI in, then the person adds a model key. Only for the local server:
 * an explicit origin names a server this CLI did not start.
 */
const serverStep = async (
  api_access: Awaited<ReturnType<typeof signInStatus>>,
  account: z.infer<typeof accountOptionsSchema>,
) => {
  if ((account.apiOrigin ?? process.env['MALM_API_ORIGIN']) !== undefined) {
    return null;
  }
  const state = await readServerState();
  if (api_access.status === 'failed') {
    return state === undefined ? upStep(process.cwd()) : null;
  }
  return (await readyLocalServerOrigin()) === api_access.origin
    ? modelStep(state, process.cwd())
    : null;
};

type StatusResult = Omit<Awaited<ReturnType<typeof inspectSkills>>, 'api_access'> & {
  api_access: Awaited<ReturnType<typeof signInStatus>>;
  runtime: ReturnType<typeof runtimeStatus>;
  starter_placeholders: boolean;
};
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

const starterFields = ({ starter_placeholders: starter }: StatusResult): Field[] =>
  starter ? [['Starter', 'eval.json still has placeholders']] : [];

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
  ...starterFields(result),
  ['Last sync', lastSyncText(result)],
  ...pendingFields(result),
  [
    'Sign-in',
    result.api_access.status === 'signed_in'
      ? `${result.api_access.organization.name ?? result.api_access.organization.id} on ${result.api_access.origin}`
      : `${result.api_access.code}: ${result.api_access.hint}`,
  ],
  [
    'Node.js',
    `${result.runtime.node}${result.runtime.supported ? '' : ` (unsupported; install Node.js ${result.runtime.required})`}`,
  ],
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
  const starter = result.starter_placeholders
    ? '\neval.json still has the starter placeholders (the "Replace this prompt" text, your-tool): replace them with your own task and tool using the malm-eval-setup Skill.'
    : '';
  return `${result.next}${starter}${setup}${next}${after}`;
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
    .description(
      'Inspect local Skills, configuration, last synchronization, sign-in and the Node.js runtime\n\nThe sign-in check asks the selected server who this CLI is; nothing else is checked on the server.',
    )
    .option(
      '--config <file>',
      'Configuration relative to the project directory (default: eval.json)',
    )
    .option('--project-dir <directory>', 'Project directory to inspect')
    .action(async (raw: z.input<typeof managementOptionsSchema>) => {
      const query = managementOptionsSchema.parse(raw);
      const local = await inspectSkills(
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
      const api_access = await signInStatus(options());
      const step = local.pending_synchronization ? null : await serverStep(api_access, options());
      const result = {
        ...withoutWhoamiStep(local, api_access),
        ...step,
        ...(step && { setup_action: null, account_setup: null }),
        runtime: runtimeStatus(),
        starter_placeholders:
          local.configuration.status === 'valid' &&
          hasStarterPlaceholders(await readFile(local.configuration.path, 'utf8')),
      };
      printResult(result, mode(), {
        title: 'Local evaluation status',
        fields: statusFields(result),
        next: statusNext(result),
      });
    });
};
