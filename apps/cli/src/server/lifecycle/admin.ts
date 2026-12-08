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
  slug?: string;
};

export const selectServerAdmin = (options: {
  adminEmail?: string | undefined;
  adminName?: string | undefined;
  adminOrg?: string | undefined;
  adminSlug?: string | undefined;
}): ServerAdminIdentity | undefined => {
  const { adminEmail, adminName, adminOrg, adminSlug } = options;
  if ([adminEmail, adminName, adminOrg, adminSlug].every((value) => value === undefined)) {
    return undefined;
  }
  if (!adminEmail || !adminName || !adminOrg) {
    throw serverError(
      'INVALID_ARGUMENTS',
      'Creating the first admin needs an email, a name and an organization together.',
      'Run malm server up --admin-email you@example.com --admin-name "Your Name" --admin-org "Your Organization".',
    );
  }
  return {
    email: adminEmail,
    name: adminName,
    org: adminOrg,
    ...(adminSlug ? { slug: adminSlug } : {}),
  };
};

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

const adminResultFrom = (stdout: string) => {
  const line = stdout.trim().split('\n').findLast(Boolean);
  try {
    const parsed = adminCreateResultSchema.safeParse(parseJson(line ?? ''));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

const adminCreateFailure = (result: Awaited<ReturnType<typeof runProcess>>) => {
  const stderr = redactToolOutput(result.stderr);
  if (/(?:Cannot find (?:module|package)|MODULE_NOT_FOUND)/u.test(result.stderr)) {
    return serverError(
      'ADMIN_ENTRY_MISSING',
      'The API image does not contain the built-in admin command.',
      'Add admin to the API build entries, rebuild the image, and run malm server up again. The cluster was left running.',
      stderr ? { stderr } : undefined,
    );
  }
  const failure = adminErrorFrom(result.stderr);
  return serverError(
    'ADMIN_CREATE_FAILED',
    failure?.message ?? 'Creating the first admin failed.',
    'Inspect the reported admin error, then run malm server up with the same admin options again.',
    {
      ...(failure ? { admin_code: failure.code, admin_message: failure.message } : {}),
      ...(stderr ? { stderr } : {}),
    },
  );
};

export const createAdmin = async (
  run: typeof runProcess,
  target: ToolTarget,
  selected: ServerAdminIdentity,
): Promise<z.infer<typeof adminCreateResultSchema>> => {
  const result = await run([
    ...kubectlContainer(serverNamespace, { target }),
    'exec',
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
  ]);
  if (result.code !== 0) {
    throw adminCreateFailure(result);
  }
  const created = adminResultFrom(result.stdout);
  if (created) {
    return created;
  }
  throw serverError(
    'ADMIN_RESPONSE_INVALID',
    'The admin command did not print a set-password link.',
    'Run the admin command again in the API pod; the cluster was left running.',
  );
};
