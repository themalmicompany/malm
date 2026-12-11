import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CliError } from '../../../errors.ts';
import { writeFileAtomic } from '../../../files.ts';
import type { z } from 'zod';
import { parseJson } from '@malm/contracts';
import type { accountOptionsSchema } from '../../account.schema.ts';
import { loadAccount } from '../../account.ts';
import { planSecretReadFailureSchema, planSecretRecordSchema } from './plan-secret.schema.ts';
import type { PlanSecretRecord } from './plan-secret.schema.ts';
import {
  controllerNamespace,
  kubectlContainer,
  k3dTarget,
  type ToolTarget,
} from '../../../server/lifecycle.ts';
import { runProcess } from '../../../server/process.ts';
import { selectedLocalServer } from '../../origin.ts';
import { readExecution } from '../execution/access.ts';

/** The controller derives this name; the submission never sends it. */
export const planSecretName = (executionId: string): string => `malm-plan-${executionId}`;

const managedByLabel = 'app.kubernetes.io/managed-by=malm-cli';
const planSecretLabelSelector = managedByLabel + ',malm.dev/execution-id';

/** One key per plan the execution runs on: the Claude plan token, the ChatGPT plan auth.json. */
export type PlanCredentials = { claudeToken?: string; chatgptAuthJson?: string };

const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');

export const planSecretManifest = (input: {
  executionId: string;
  orgId: string;
  credentials: PlanCredentials;
}) => ({
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: {
    name: planSecretName(input.executionId),
    labels: {
      'app.kubernetes.io/managed-by': 'malm-cli',
      'malm.dev/execution-id': input.executionId,
      'malm.dev/org-id': input.orgId,
    },
  },
  type: 'Opaque',
  data: {
    ...(input.credentials.claudeToken !== undefined
      ? { 'oauth-token': base64(input.credentials.claudeToken) }
      : {}),
    ...(input.credentials.chatgptAuthJson !== undefined
      ? { 'auth.json': base64(input.credentials.chatgptAuthJson) }
      : {}),
  },
});

type PlanSecretTarget = {
  run?: typeof runProcess;
  target: ToolTarget;
  namespace: string;
};

/**
 * Create the Secret over stdin, so no credential appears in argv or on disk.
 * `create` (never `apply`) keeps it out of the last-applied annotation,
 * and an existing Secret is a failure: a later submission never overwrites one.
 */
export const createPlanSecret = async (
  input: PlanSecretTarget & { executionId: string; orgId: string; credentials: PlanCredentials },
) => {
  const run = input.run ?? runProcess;
  const manifest = planSecretManifest(input);
  const result = await run(
    [
      ...kubectlContainer(input.namespace, { stdin: true, target: input.target }),
      'create',
      '--filename',
      '-',
    ],
    { input: `${JSON.stringify(manifest)}\n` },
  );
  if (result.code !== 0) {
    throw new CliError({
      code: 'AI_PROVIDER_SECRET_FAILED',
      message: 'The plan Secret could not be created.',
      hint: 'Check the cluster connection, then run the evaluation again.',
    });
  }
};

export const deletePlanSecret = async (
  input: PlanSecretTarget & { executionId: string },
): Promise<boolean> => {
  const run = input.run ?? runProcess;
  const result = await run([
    ...kubectlContainer(input.namespace, { target: input.target }),
    'delete',
    'secret',
    planSecretName(input.executionId),
    '--ignore-not-found',
  ]);
  return result.code === 0;
};

/**
 * Plan Secrets the CLI owns in one trial namespace, by name only. A jsonpath
 * request keeps every Secret's data (the token) out of this process's memory.
 */
const listPlanSecrets = async (input: {
  run?: typeof runProcess;
  target: ToolTarget;
  namespace: string;
}): Promise<string[]> => {
  const run = input.run ?? runProcess;
  const result = await run([
    ...kubectlContainer(input.namespace, { target: input.target }),
    'get',
    'secret',
    '--selector',
    planSecretLabelSelector,
    '--output',
    'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}',
  ]);
  if (result.code !== 0) {
    return [];
  }
  return result.stdout
    .split('\n')
    .map((name) => name.trim())
    .filter((name) => name.startsWith('malm-plan-'));
};

const malmHome = (): string => resolve(process.env['MALM_HOME'] ?? join(homedir(), '.malm'));
const planSecretRecordPath = (executionId: string): string =>
  join(malmHome(), 'server', 'plan-secrets', `${executionId}.json`);

/** Metadata only: no plan credential is ever written here or anywhere else on disk. */
export const writePlanSecretRecord = async (record: PlanSecretRecord): Promise<void> => {
  const path = planSecretRecordPath(record.execution_id);
  await writeFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
};

export const readPlanSecretRecord = async (
  executionId: string,
): Promise<PlanSecretRecord | undefined> => {
  try {
    return planSecretRecordSchema.parse(
      parseJson(await readFile(planSecretRecordPath(executionId), 'utf8')),
    );
  } catch {
    return undefined;
  }
};

export const removePlanSecretRecord = async (executionId: string): Promise<void> => {
  await rm(planSecretRecordPath(executionId), { force: true });
};

type AccountOptions = z.infer<typeof accountOptionsSchema>;

const localTarget = async (accountOptions: AccountOptions) => {
  if (!(await selectedLocalServer(accountOptions))) {
    return undefined;
  }
  return k3dTarget();
};

const planTarget = async (
  accountOptions: AccountOptions,
  run: typeof runProcess,
): Promise<(PlanSecretTarget & { target: ToolTarget }) | undefined> => {
  const target = await localTarget(accountOptions);
  if (!target) {
    return undefined;
  }
  const namespace = await controllerNamespace(run, target);
  return { target, namespace, run };
};

/**
 * A Secret may go once its execution is finished, or cannot be resolved.
 * `unknown` stays here for a definitely-missing execution (an API 404).
 */
const removable = new Set(['completed', 'failed', 'cancelled', 'unknown']);

/** The API definitely reported no such execution, rather than failing to answer. */
const executionMissing = (error: unknown): boolean => {
  const parsed = planSecretReadFailureSchema.safeParse(error);
  return parsed.success && parsed.data.details.status === 404;
};

/**
 * Remove this execution's Secret and metadata. A no-op when no plan Secret was
 * recorded, so ordinary watch/cancel commands never touch Kubernetes secrets.
 * The local record is dropped only after the Secret delete succeeds.
 */
export const deleteRecordedPlanSecret = async (
  accountOptions: AccountOptions,
  executionId: string,
  dependencies: { run?: typeof runProcess } = {},
): Promise<boolean> => {
  if (!(await readPlanSecretRecord(executionId))) {
    return false;
  }
  const run = dependencies.run ?? runProcess;
  const scope = await planTarget(accountOptions, run);
  if (!scope) {
    return false;
  }
  const deleted = await deletePlanSecret({ ...scope, executionId });
  if (deleted) {
    await removePlanSecretRecord(executionId);
  }
  return deleted;
};

type Account = Awaited<ReturnType<typeof loadAccount>>;

/**
 * The recorded execution's status, `unknown` when the API definitely reports it missing, or
 * undefined when this machine cannot tell (another organization, network, 5xx, auth).
 */
const recordedExecutionStatus = async (
  record: PlanSecretRecord,
  currentAccount: () => Promise<Account>,
): Promise<string | undefined> => {
  try {
    const account = await currentAccount();
    if (record.org_id !== account.identity.organization.id) {
      // The read below uses the current account's organization, so another
      // organization's execution would look definitely missing. Skip it: no
      // read and no delete without evidence that it is terminal.
      return undefined;
    }
    return (
      await readExecution(account, {
        evaluation: record.evaluation_id,
        execution: record.execution_id,
      })
    ).status;
  } catch (error) {
    return executionMissing(error) ? 'unknown' : undefined;
  }
};

/** Delete one listed Secret when its local record shows a removable execution. */
const sweepPlanSecret = async (
  scope: PlanSecretTarget,
  executionId: string,
  currentAccount: () => Promise<Account>,
): Promise<boolean> => {
  // No local record: the Secret may belong to another machine's install.
  const record = await readPlanSecretRecord(executionId);
  const status = record && (await recordedExecutionStatus(record, currentAccount));
  if (!status || !removable.has(status) || !(await deletePlanSecret({ ...scope, executionId }))) {
    return false;
  }
  await removePlanSecretRecord(executionId);
  return true;
};

/**
 * The sweep that runs after `malm eval execute`, `malm execution watch` and `malm execution cancel`. Secrets are found by label
 * with names only. It deletes only Secrets this machine recorded for the current
 * organization, and only when the API definitely reports the execution terminal
 * or definitely missing.
 * Anything else (network, 5xx, auth, an expired session) is left for a later
 * sweep; a Secret without a local record is not this machine's to delete.
 */
export const sweepTerminalPlanSecrets = async (
  accountOptions: AccountOptions,
  dependencies: { run?: typeof runProcess } = {},
): Promise<{ deleted: number }> => {
  const run = dependencies.run ?? runProcess;
  const scope = await planTarget(accountOptions, run);
  if (!scope) {
    return { deleted: 0 };
  }
  const names = await listPlanSecrets(scope);
  if (!names.length) {
    return { deleted: 0 };
  }
  let account: Account | undefined;
  const currentAccount = async () => (account ??= await loadAccount(accountOptions));
  let deleted = 0;
  for (const name of names) {
    if (await sweepPlanSecret(scope, name.slice('malm-plan-'.length), currentAccount)) {
      deleted += 1;
    }
  }
  return { deleted };
};
