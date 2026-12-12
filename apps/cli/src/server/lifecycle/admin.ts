import { randomBytes } from 'node:crypto';
import { parseJson } from '@malm/contracts';
import type { z } from 'zod';
import { redactToolOutput, serverError } from '../failures.ts';
import type { runProcess } from '../process.ts';
import { adminCreateResultSchema, adminErrorSchema } from '../server.schema.ts';
import { serverNamespace, serverRelease, type ToolTarget } from './names.ts';
import { kubectlContainer } from './tools.ts';

export type ServerAdminIdentity = {
  email: string;
  name: string;
  org: string;
  slug?: string | undefined;
};

const adminSuffixBytes = 3;

/** A fresh organization name and slug for the install; the email is the same on every server. */
export const generateServerAdmin = (): ServerAdminIdentity => {
  const suffix = randomBytes(adminSuffixBytes).toString('hex');
  return {
    email: 'admin@malm.local',
    name: 'Malm Admin',
    org: `Malm ${suffix}`,
    slug: `malm-${suffix}`,
  };
};

/** The identity a first install generates, or the one the record already holds. */
export const serverAdminFor = (existing: { admin?: ServerAdminIdentity | undefined } | undefined) =>
  existing?.admin ?? generateServerAdmin();

/** 144 bits of randomness from node:crypto; it only ever travels over stdin and one terminal print. */
export const generateAdminPassword = (): string => randomBytes(18).toString('base64url');

/** The admin command prints one JSON line on stderr when it fails. */
const adminErrorFrom = (stderr: string) => {
  const line = stderr.trim().split('\n').findLast(Boolean);
  try {
    const parsed = adminErrorSchema.safeParse(parseJson(line ?? ''));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

export const adminResultFrom = (stdout: string) => {
  const line = stdout.trim().split('\n').findLast(Boolean);
  try {
    const parsed = adminCreateResultSchema.safeParse(parseJson(line ?? ''));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

export const adminCreateFailure = (result: Awaited<ReturnType<typeof runProcess>>) => {
  const stderr = redactToolOutput(result.stderr);
  if (/(?:Cannot find (?:module|package)|MODULE_NOT_FOUND)/u.test(result.stderr)) {
    return serverError(
      'ADMIN_ENTRY_MISSING',
      'The API image does not contain the built-in admin command.',
      'Add admin to the API build entries, rebuild the image, and run malm server up again. The local server was left running.',
      stderr ? { stderr } : undefined,
    );
  }
  const failure = adminErrorFrom(result.stderr);
  return serverError(
    'ADMIN_CREATE_FAILED',
    failure?.message ?? 'Creating the first admin failed.',
    'Inspect the reported admin error, then run malm server up again.',
    {
      ...(failure ? { admin_code: failure.code, admin_message: failure.message } : {}),
      ...(stderr ? { stderr } : {}),
    },
  );
};

/** The password goes to the admin command on stdin, so it never reaches an argv or a log. */
export const createAdmin = async (
  run: typeof runProcess,
  target: ToolTarget,
  admin: { identity: ServerAdminIdentity; password: string },
): Promise<z.infer<typeof adminCreateResultSchema>> => {
  const { identity: selected, password } = admin;
  const result = await run(
    [
      ...kubectlContainer(serverNamespace, { target, stdin: true }),
      'exec',
      '--stdin',
      `deploy/${serverRelease}-api`,
      '--',
      'node',
      'dist/auth/built-in/admin.js',
      'create-admin',
      '--email',
      selected.email,
      '--name',
      selected.name,
      '--org',
      selected.org,
      ...(selected.slug ? ['--slug', selected.slug] : []),
      '--password-source',
      'stdin',
    ],
    { input: `${password}\n` },
  );
  if (result.code !== 0) {
    throw adminCreateFailure(result);
  }
  const created = adminResultFrom(result.stdout);
  if (created) {
    return created;
  }
  throw serverError(
    'ADMIN_RESPONSE_INVALID',
    'The admin command did not report the created admin.',
    'Run malm server up again; the cluster was left running.',
  );
};

/**
 * Resumes a suspended organization through the lifecycle command, with the
 * operator database role the report publisher already holds; the URL stays in the pod.
 */
export const resumeOrganization = async (
  run: typeof runProcess,
  target: ToolTarget,
  organizationId: string,
): Promise<void> => {
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'exec',
    `deploy/${serverRelease}-report-publisher`,
    '--',
    'env',
    `ORG_ID=${organizationId}`,
    'ORGANIZATION_ACTION=resume',
    'sh',
    '-c',
    'POLICY_DATABASE_URL="$DISPATCH_DATABASE_URL" exec node dist/auth/lifecycle/main.js',
  ]);
  if (result.code !== 0) {
    const stderr = redactToolOutput(result.stderr);
    throw serverError(
      'ADMIN_CREATE_FAILED',
      'Resuming the local organization failed.',
      'Run malm server up again; the cluster was left running.',
      stderr ? { stderr } : undefined,
    );
  }
};
