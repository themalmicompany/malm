import { and, eq } from 'drizzle-orm';
import {
  ApiError,
  sandboxProviderNames,
  sandboxSettingsSchema,
  verifiedSandboxProviders,
  kubernetesSandboxProvider,
  isSandboxProvider,
  type SandboxProviderEntry,
  type SandboxSelect,
  type SandboxSelection,
  type SandboxSettings,
} from '@malm/contracts';
import type { Database, Transaction } from '../database/connection.ts';
import { sandboxSelections } from '../evals/database/tables/sandbox-selections.ts';
import { secrets } from '../evals/database/tables/secrets.ts';

/** Every sandbox this release offers, verified ones first by the order of the names. */
export const sandboxProviders: readonly SandboxProviderEntry[] = sandboxProviderNames.map(
  (provider) => ({ provider, verified: verifiedSandboxProviders.includes(provider) }),
);

/**
 * The organization's sandbox. It is `kubernetes` when nothing is stored or when the
 * stored provider is one this release no longer offers. The secret is its name and
 * may have been disabled since it was chosen; a caller that uses it must check.
 */
export const readSandboxSelection = async (
  db: Transaction | Database,
  orgId: string,
): Promise<SandboxSelection> => {
  const [row] = await db
    .select({ provider: sandboxSelections.provider, secret: secrets.name })
    .from(sandboxSelections)
    .leftJoin(secrets, and(eq(secrets.id, sandboxSelections.secret_id), eq(secrets.org_id, orgId)))
    .where(eq(sandboxSelections.org_id, orgId));
  const provider =
    row && isSandboxProvider(row.provider) ? row.provider : kubernetesSandboxProvider;
  return {
    provider,
    secret: provider === kubernetesSandboxProvider ? null : (row?.secret ?? null),
  };
};

/** Everything `malm sandboxes list` shows, and the result of choosing a sandbox. */
export const sandboxSettings = async (
  db: Transaction | Database,
  orgId: string,
): Promise<SandboxSettings> =>
  sandboxSettingsSchema.parse({
    selection: await readSandboxSelection(db, orgId),
    providers: sandboxProviders,
  });

const requireProvider = (provider: string) => {
  if (!isSandboxProvider(provider)) {
    throw new ApiError(
      400,
      'SANDBOX_PROVIDER_UNKNOWN',
      `Harbor does not offer the ${provider} sandbox provider.`,
      { hint: 'Run malm sandboxes list to see the providers this server offers.' },
    );
  }
  return provider;
};

/** The id of the active `sandbox` secret a provider needs, or none for Kubernetes. */
const sandboxSecret = async (
  db: Transaction,
  { orgId, provider, name }: { orgId: string; provider: string; name: string | undefined },
) => {
  if (provider === kubernetesSandboxProvider) {
    if (name !== undefined) {
      throw new ApiError(
        400,
        'SANDBOX_SECRET_UNEXPECTED',
        'Kubernetes is Malm’s own sandbox, so it takes no secret.',
        { hint: 'Run malm sandboxes use kubernetes without --secret.' },
      );
    }
    return null;
  }
  if (name === undefined) {
    throw new ApiError(
      409,
      'SANDBOX_SECRET_REQUIRED',
      `${provider} needs the name of its sandbox secret.`,
      {
        hint: `Add one with malm secrets add <name> --use sandbox, then run malm sandboxes use ${provider} --secret <name>.`,
      },
    );
  }
  const [row] = await db
    .select({ id: secrets.id, use: secrets.use, status: secrets.status })
    .from(secrets)
    .where(and(eq(secrets.org_id, orgId), eq(secrets.name, name)))
    .limit(1);
  if (!row) {
    throw new ApiError(
      404,
      'SECRET_NOT_FOUND',
      `No secret named ${name} exists in this organization.`,
      {
        hint: 'Run malm secrets list to check the names in this organization.',
      },
    );
  }
  if (row.use !== 'sandbox') {
    throw new ApiError(
      409,
      'SANDBOX_SECRET_USE_INVALID',
      `Secret ${name} has use ${row.use}; a provider sandbox needs a sandbox secret.`,
      {
        hint: `Add one with malm secrets add <name> --use sandbox, then run malm sandboxes use ${provider} --secret <name>.`,
      },
    );
  }
  if (row.status !== 'active') {
    throw new ApiError(409, 'SANDBOX_SECRET_DISABLED', `Secret ${name} is disabled.`, {
      hint: 'Add a new sandbox secret and choose it with malm sandboxes use.',
    });
  }
  return row.id;
};

/** Store the organization's choice and return the settings the caller shows. */
export const selectSandbox = async (
  db: Transaction,
  orgId: string,
  input: SandboxSelect,
): Promise<SandboxSettings> => {
  const provider = requireProvider(input.provider);
  const secretId = await sandboxSecret(db, { orgId, provider, name: input.secret });
  await db
    .insert(sandboxSelections)
    .values({ org_id: orgId, provider, secret_id: secretId })
    .onConflictDoUpdate({
      target: sandboxSelections.org_id,
      set: { provider, secret_id: secretId, updated_at: new Date() },
    });
  return sandboxSettings(db, orgId);
};
