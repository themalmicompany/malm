import type { Actor, Organization } from '@malm/contracts';
import type { Transaction } from '../../database/connection.ts';
export type TenantTransaction = <T>(
  work: (client: Transaction, org: Organization, actor: Actor) => Promise<T>,
) => Promise<T>;
