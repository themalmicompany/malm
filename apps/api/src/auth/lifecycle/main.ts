import { assertRestrictedRole } from '../../database/connection.ts';
import { openDatabase } from '../../database/client.ts';
import { lifecycleConfigSchema } from './lifecycle.schema.ts';
import { applyOrganizationAction } from './apply.ts';

const config = lifecycleConfigSchema.parse(process.env);
const pool = openDatabase(config.POLICY_DATABASE_URL);
try {
  await assertRestrictedRole(pool, 'malm_operator');
  const result = await applyOrganizationAction(pool, config.ORG_ID, config.ORGANIZATION_ACTION);
  console.log(JSON.stringify(result));
} finally {
  await pool.$client.end();
}
