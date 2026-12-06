import { sql } from 'drizzle-orm';
import { assertRestrictedRole, type Database, type Transaction } from './connection.ts';
import type { ActorPrincipal } from '@malm/contracts';
import { organizationSchema, ApiError } from '@malm/contracts';
import { runtimeRoleSchema } from '../config.schema.ts';

export { openDatabase } from './connection.ts';
export const checkRuntimeRole = async (pool: Database) => {
  await assertRestrictedRole(pool, 'malm_api');
  const result = await pool.execute(
    // The global price catalog has no tenant data and no RLS by design; every other
    // malm table must be protected so a new table cannot silently ship unprotected.
    // Built-in identity has no RLS either: its isolation is the grant boundary, so
    // anything but malm_auth (or an object's owner) holding privileges in `auth`,
    // membership in malm_auth, the global read/write roles, or any superuser role,
    // or a non-superuser owning an auth object is a widened boundary. NULL ACLs use
    // acldefault so defaults count too.
    sql`SELECT NOT EXISTS (SELECT 1 FROM pg_class WHERE relowner = pg_roles.oid AND relnamespace = 'malm'::regnamespace) AS owns_no_tables, ARRAY(SELECT c.relname::text FROM pg_class c WHERE c.relnamespace='malm'::regnamespace AND c.relkind IN ('r','p') AND c.relname NOT IN ('model_prices','model_price_syncs') AND NOT (c.relrowsecurity AND c.relforcerowsecurity) ORDER BY c.relname) AS unprotected_tables, (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace='malm'::regnamespace AND c.relkind IN ('r','p')) AS malm_tables, ARRAY(SELECT DISTINCT offender FROM (
      SELECT CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(g.grantee) END || ': ' || g.privilege_type || ' on auth' AS offender
      FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) g
      WHERE n.nspname='auth' AND g.grantee <> n.nspowner AND g.grantee NOT IN (SELECT oid FROM pg_roles WHERE rolname='malm_auth')
      UNION ALL
      SELECT CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(g.grantee) END || ': ' || g.privilege_type || ' on auth.' || c.relname AS offender
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) g
      WHERE n.nspname='auth' AND g.grantee <> c.relowner AND g.grantee NOT IN (SELECT oid FROM pg_roles WHERE rolname='malm_auth')
      UNION ALL
      SELECT CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(g.grantee) END || ': ' || g.privilege_type || ' on auth.' || c.relname || '.' || a.attname AS offender
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(a.attacl) g
      WHERE n.nspname='auth' AND a.attacl IS NOT NULL AND a.attnum > 0 AND NOT a.attisdropped AND g.grantee <> c.relowner AND g.grantee NOT IN (SELECT oid FROM pg_roles WHERE rolname='malm_auth')
      UNION ALL
      SELECT CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(g.grantee) END || ': ' || g.privilege_type || ' on auth.' || p.proname || '(...)' AS offender
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) g
      WHERE n.nspname='auth' AND g.grantee <> p.proowner AND g.grantee NOT IN (SELECT oid FROM pg_roles WHERE rolname='malm_auth')
      UNION ALL
      SELECT pg_get_userbyid(m.member) || ': member of ' || pg_get_userbyid(m.roleid) AS offender
      FROM pg_auth_members m
      WHERE m.roleid IN (SELECT oid FROM pg_roles WHERE rolname IN ('malm_auth','pg_read_all_data','pg_write_all_data') OR rolsuper)
      UNION ALL
      SELECT pg_get_userbyid(n.nspowner) || ': owns auth' AS offender
      FROM pg_namespace n JOIN pg_roles o ON o.oid = n.nspowner
      WHERE n.nspname='auth' AND NOT o.rolsuper
      UNION ALL
      SELECT pg_get_userbyid(c.relowner) || ': owns auth.' || c.relname AS offender
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles o ON o.oid = c.relowner
      WHERE n.nspname='auth' AND NOT o.rolsuper
      UNION ALL
      SELECT pg_get_userbyid(p.proowner) || ': owns auth.' || p.proname || '(...)' AS offender
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles o ON o.oid = p.proowner
      WHERE n.nspname='auth' AND NOT o.rolsuper
    ) offenders ORDER BY offender) AS auth_grant_offenders FROM pg_roles WHERE rolname = current_user`,
  );
  const { owns_no_tables, unprotected_tables, malm_tables, auth_grant_offenders } =
    runtimeRoleSchema.parse(result.rows[0]);
  if (!owns_no_tables) {
    throw new Error('API database role must own no malm tables.');
  }
  if (malm_tables === 0) {
    throw new Error('No malm tables exist; apply the database migrations before starting the API.');
  }
  if (unprotected_tables.length > 0) {
    throw new Error(
      `Forced tenant policies must be enabled on every malm table; missing: ${unprotected_tables.join(', ')}. Apply pending migrations, or add a migration that enables and forces row-level security on these tables.`,
    );
  }
  if (auth_grant_offenders.length > 0) {
    throw new Error(
      `Only malm_auth may access the auth schema; found: ${auth_grant_offenders.join(', ')}. Revoke the listed privileges and role memberships, and give any listed object back to the superuser migrator (ALTER ... OWNER TO); built-in identity tables rely on grants, not row-level security.`,
    );
  }
};

export const inOrganization = async <T>(
  pool: Database,
  principal: ActorPrincipal,
  work: (
    client: Transaction,
    organization: ReturnType<typeof organizationSchema.parse>,
  ) => Promise<T>,
  write = false,
): Promise<T> => {
  const orgId = principal.org_id;
  return pool.transaction(async (client) => {
    await client.execute(sql`SELECT set_config('malm.org_id', ${orgId}, true)`);
    // The tenant setting scopes every tenant table and the organization row.
    const result = await client.execute(
      sql`SELECT id, status FROM malm.organizations WHERE id = ${orgId}::uuid FOR ${sql.raw(write ? 'NO KEY UPDATE' : 'SHARE')}`,
    );
    if (!result.rows.length) {
      throw new ApiError(403, 'ORG_NOT_ENROLLED', 'Organization is not enrolled.');
    }
    const organization = organizationSchema.parse(result.rows[0]);
    if (organization.status !== 'active') {
      throw new ApiError(403, 'ORG_SUSPENDED', 'Organization is suspended.');
    }
    const value = await work(client, organization);
    return value;
  });
};
