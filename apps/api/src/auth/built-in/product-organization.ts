import { eq, sql } from 'drizzle-orm';
import { type AuthDatabase, organization as organizationTable } from './database/schema.ts';

/** The product organization row mirrors each Better Auth organization. */
export const productOrganizations = (database: AuthDatabase) => {
  const linkOrganization = async (organization: { id: string }) => {
    await database.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organization.id}, true)`);
      await tx.execute(
        sql`INSERT INTO malm.organizations(id) VALUES(${organization.id}::uuid) ON CONFLICT(id) DO NOTHING`,
      );
    });
  };

  /**
   * The create hook is the fast path. A read-only transaction checks for the
   * product row first, so a request only writes when a hook failed to link it.
   * The row is RLS-protected, so the tenant setting must be in scope to see it.
   */
  const ensureProductOrganization = async (organization: { id: string }) => {
    const missing = await database.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('malm.org_id', ${organization.id}, true)`);
      const linked = await tx.execute(
        sql`SELECT id FROM malm.organizations WHERE id = ${organization.id}::uuid LIMIT 1`,
      );
      return linked.rows.length === 0;
    });
    if (missing) {
      await linkOrganization(organization);
    }
  };

  /**
   * The repair the session and CLI principal paths run after their membership
   * check: the create hook is the fast path, and a product row lost to a hook
   * failure is restored here before `inOrganization` reads it. (The API-key path
   * reads the product row anyway, so it repairs from that read.)
   */
  const relinkProductOrganization = async (organizationId: string) => {
    const [organization] = await database
      .select({ name: organizationTable.name })
      .from(organizationTable)
      .where(eq(organizationTable.id, organizationId))
      .limit(1);
    if (organization) {
      await ensureProductOrganization({ id: organizationId });
    }
    return organization?.name;
  };

  return { linkOrganization, ensureProductOrganization, relinkProductOrganization };
};
