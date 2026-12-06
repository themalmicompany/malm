import { sql } from 'drizzle-orm';
import type { Database } from '../../database/connection.ts';
import { organizationLifecycleSchema } from './lifecycle.schema.ts';

/** Records the operator decision as the organization's admission status. */
export const applyOrganizationAction = async (
  pool: Database,
  orgId: string,
  action: 'suspend' | 'resume',
) =>
  pool.transaction(async (client) => {
    await client.execute(sql`SET LOCAL lock_timeout='1s'`);
    // Forced RLS scopes the operator policy to the one organization it acts on.
    await client.execute(sql`SELECT set_config('malm.org_id', ${orgId}, true)`);
    const updated = await client.execute(sql`UPDATE malm.organizations
       SET status=${action === 'suspend' ? 'suspended' : 'active'}, updated_at=now()
       WHERE id=${orgId}::uuid
       RETURNING id,status`);
    if (!updated.rows.length) {
      throw new Error('Organization is not enrolled.');
    }
    return organizationLifecycleSchema.parse(updated.rows[0]);
  });
