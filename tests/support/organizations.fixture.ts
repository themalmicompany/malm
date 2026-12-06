import { sql } from 'drizzle-orm';
import type { Database } from '../../apps/api/src/database/connection.ts';

/**
 * Enroll one tenant. A Malm organization is the Better Auth organization row:
 * both carry the same id, so a fixture needs the identity row first.
 */
export const enrollOrganization = async (database: Database, id: string, name = 'Fixture') => {
  await database.execute(
    sql`INSERT INTO auth.organization(id,name,slug,created_at) VALUES(${id}::uuid,${name},${id},now()) ON CONFLICT (id) DO NOTHING`,
  );
  await database.execute(
    sql`INSERT INTO malm.organizations(id) VALUES(${id}::uuid) ON CONFLICT (id) DO NOTHING`,
  );
};
