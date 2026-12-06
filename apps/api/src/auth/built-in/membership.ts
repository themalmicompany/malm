import { and, eq } from 'drizzle-orm';
import { ApiError, type ApiErrorCode } from '@malm/contracts';
import { type AuthDatabase, type AuthTransaction, member } from './database/schema.ts';

/** The stable answer for a signed-in user who belongs to no organization. */
export const ORG_NOT_SELECTED = 'ORG_NOT_SELECTED' satisfies ApiErrorCode;

type Database = AuthDatabase | AuthTransaction;

/** The role for one membership, or undefined when there is none. */
export const membershipRole = async (
  database: Database,
  userId: string,
  organizationId: string,
) => {
  const rows = await database
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.user_id, userId), eq(member.organization_id, organizationId)))
    .limit(1);
  return rows[0]?.role;
};

/**
 * Membership is read from `auth.member` on every check, so removing a member
 * ends access immediately for a session principal and for a CLI token alike.
 * The database is a parameter so a caller already inside a transaction uses its
 * own connection instead of taking a second one from the pool.
 */
export const membershipExists = async (
  database: Database,
  userId: string,
  organizationId: string,
) => (await membershipRole(database, userId, organizationId)) !== undefined;

export const belongsToAnyOrganization = async (database: Database, userId: string) => {
  const rows = await database
    .select({ id: member.id })
    .from(member)
    .where(eq(member.user_id, userId))
    .limit(1);
  return rows.length > 0;
};

/**
 * A user with no membership anywhere gets the same stable answer every time,
 * and resolving a principal never creates an organization.
 */
export const noOrganization = () =>
  new ApiError(
    403,
    ORG_NOT_SELECTED,
    'You are not a member of any organization. Ask an admin for an invitation.',
  );

/**
 * Refuses an organization the user is not a member of, with the session
 * principal's answers, and otherwise answers the membership role it read.
 */
export const requireMembership = async (
  database: Database,
  userId: string,
  organizationId: string,
) => {
  const role = await membershipRole(database, userId, organizationId);
  if (role !== undefined) {
    return role;
  }
  if (!(await belongsToAnyOrganization(database, userId))) {
    throw noOrganization();
  }
  throw new ApiError(403, 'ORG_MEMBERSHIP_REQUIRED', 'You are not a member of that organization.');
};
