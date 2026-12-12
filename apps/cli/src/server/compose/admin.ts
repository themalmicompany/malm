import { writeServerApiKey } from '../api-key-file.ts';
import { serverError } from '../failures.ts';
import { adminCreateFailure, adminResultFrom, generateAdminPassword } from '../lifecycle/admin.ts';
import type { ServerAdminIdentity } from '../lifecycle/admin.ts';
import type { runProcess } from '../process.ts';
import { passwordNotShown, savedKeyState } from '../sign-in.ts';
import { composeExec } from './services.ts';

type Run = typeof runProcess;

/** The admin command reads the password from stdin; it never reaches an argv. */
const createAdmin = async (
  run: Run,
  admin: { identity: ServerAdminIdentity; password: string },
) => {
  const { identity, password } = admin;
  const result = await composeExec(run, {
    service: 'api',
    command: [
      'node',
      'dist/auth/built-in/admin.js',
      'create-admin',
      '--email',
      identity.email,
      '--name',
      identity.name,
      '--org',
      identity.org,
      ...(identity.slug ? ['--slug', identity.slug] : []),
      '--password-source',
      'stdin',
    ],
    input: `${password}\n`,
  });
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
    'Run malm server up again; the local server was left running.',
  );
};

/**
 * Resumes a suspended organization through the lifecycle command, with the
 * operator database role the report publisher holds; the URL stays in the
 * container.
 */
const resumeOrganization = async (run: Run, organizationId: string): Promise<void> => {
  const result = await composeExec(run, {
    service: 'report-publisher',
    command: [
      'env',
      `ORG_ID=${organizationId}`,
      'ORGANIZATION_ACTION=resume',
      'sh',
      '-c',
      'POLICY_DATABASE_URL="$DISPATCH_DATABASE_URL" exec node dist/auth/lifecycle/main.js',
    ],
  });
  if (result.code !== 0) {
    throw serverError(
      'ADMIN_CREATE_FAILED',
      'Resuming the local organization failed.',
      'Run malm server up again; the local server was left running.',
    );
  }
};

/**
 * The admin and its one printed password, or nothing when the admin already has
 * a sign-in. The organization API key is saved before the install is marked
 * ready, so an interrupted run saves a fresh one on the retry.
 */
export const ensureFirstAdmin = async (options: {
  run: Run;
  port: number;
  identity: ServerAdminIdentity;
  reusable: boolean;
}): Promise<{ admin: { email: string; password: string } | null; next: string[] }> => {
  const { run, port, identity, reusable } = options;
  const saved = reusable ? await savedKeyState(port) : 'refused';
  if (saved === 'accepted') {
    return { admin: null, next: [] };
  }
  const password = generateAdminPassword();
  const created = await createAdmin(run, { identity, password });
  // The new key is saved first, so a rerun after a failed resume still finds the organization suspended.
  await writeServerApiKey(created.apiKey);
  if (saved === 'inactive') {
    await resumeOrganization(run, created.organization.id);
  }
  return created.passwordSet
    ? { admin: { email: identity.email, password }, next: [] }
    : { admin: null, next: passwordNotShown };
};
