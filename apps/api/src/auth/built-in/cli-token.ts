import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { ApiError, newId } from '@malm/contracts';
import {
  type AuthDatabase,
  type AuthTransaction,
  cliToken,
  cliTokenFamily,
  deviceCode,
} from './database/schema.ts';
import { membershipExists, requireMembership } from './membership.ts';
import { CLI_ACCESS_TOKEN_PREFIX, CLI_REFRESH_TOKEN_PREFIX } from './cli-token-prefix.ts';

/** The only CLI client id the device grant accepts. */
export const CLI_CLIENT_ID = 'malm-cli';
/** An access token lives one hour; the CLI exchanges the refresh token for a new one. */
const accessTokenSeconds = 60 * 60;
/** A refresh token lives 30 days and rotates on every use. */
const refreshTokenSeconds = 30 * 24 * 60 * 60;

/**
 * A verified CLI credential. It carries `user_id`, never `key_id`, so it cannot
 * be mistaken for an organization API key principal. `role` is the Better Auth
 * membership role read on every verification.
 */
export type CliPrincipal = { user_id: string; org_id: string; role: string };

/** One issued pair. The raw values are returned once and only their hashes are stored. */
export type CliTokenPair = {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_expires_in: number;
};

type Database = AuthDatabase | AuthTransaction;

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;

/** An unknown, expired or revoked CLI credential; the CLI signs in again. */
const invalidToken = () =>
  new ApiError(401, 'ORG_CLI_TOKEN_INVALID', 'Run malm login to sign in again.');

const invalidGrant = () =>
  new APIError('BAD_REQUEST', {
    error: 'invalid_grant',
    error_description: 'The refresh token is invalid or expired.',
  });

const hashable = (token: string) => token.length > 0 && token.length <= 8192;

/**
 * Opaque CLI credentials stored as SHA-256 hashes. Every pair belongs to one
 * family started by a device grant; rotating replaces the refresh token and a
 * reused refresh token revokes the family, so a leaked pair does not survive.
 */
export const createCliTokens = (database: AuthDatabase) => {
  const insertPair = async (
    db: Database,
    input: { familyId: string; userId: string; organizationId: string },
  ): Promise<CliTokenPair> => {
    const now = Date.now();
    const accessToken = newToken(CLI_ACCESS_TOKEN_PREFIX);
    const refreshToken = newToken(CLI_REFRESH_TOKEN_PREFIX);
    await db.insert(cliToken).values([
      {
        id: newId(),
        family_id: input.familyId,
        user_id: input.userId,
        organization_id: input.organizationId,
        kind: 'access',
        token_sha256: tokenHash(accessToken),
        expires_at: new Date(now + accessTokenSeconds * 1000),
      },
      {
        id: newId(),
        family_id: input.familyId,
        user_id: input.userId,
        organization_id: input.organizationId,
        kind: 'refresh',
        token_sha256: tokenHash(refreshToken),
        expires_at: new Date(now + refreshTokenSeconds * 1000),
      },
    ]);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: accessTokenSeconds,
      refresh_expires_in: refreshTokenSeconds,
    };
  };

  /**
   * Revocation writes the family row first, then every token row. Rotation and
   * logout both take the family lock before any token row, so the lock order is
   * always family then tokens: a pair cannot be issued after the family was
   * revoked, and a revocation that waits for a rotation still sees its pair.
   */
  const revokeFamily = async (db: Database, familyId: string) => {
    const now = new Date();
    await db
      .update(cliTokenFamily)
      .set({ revoked_at: now })
      .where(and(eq(cliTokenFamily.id, familyId), isNull(cliTokenFamily.revoked_at)));
    await db
      .update(cliToken)
      .set({ revoked_at: now })
      .where(and(eq(cliToken.family_id, familyId), isNull(cliToken.revoked_at)));
  };

  /** Reads the family without locking, so every writer locks the family row first. */
  const locateFamily = async (token: string) => {
    if (!hashable(token)) {
      return undefined;
    }
    const [row] = await database
      .select({ id: cliToken.id, family_id: cliToken.family_id })
      .from(cliToken)
      .where(and(eq(cliToken.token_sha256, tokenHash(token)), eq(cliToken.kind, 'refresh')))
      .limit(1);
    return row;
  };

  const pruneExpired = async () => {
    await database.execute(
      sql`DELETE FROM auth.cli_token WHERE expires_at < now() - interval '1 day'`,
    );
    await database.execute(
      sql`DELETE FROM auth.cli_token_family family WHERE NOT EXISTS (SELECT 1 FROM auth.cli_token token WHERE token.family_id = family.id)`,
    );
    await database.execute(
      sql`DELETE FROM auth.device_code WHERE expires_at < now() - interval '1 hour'`,
    );
  };

  // shortcut: prunes on about 1% of successful issuances; move to a scheduled job if these tables ever matter for load.
  const maybePrune = async () => {
    if (Math.random() >= 0.01) {
      return;
    }
    // Opportunistic cleanup never fails a token operation that already succeeded.
    await pruneExpired().catch(() => undefined);
  };

  const findToken = async (token: string, kind: 'access' | 'refresh') => {
    if (!hashable(token)) {
      return undefined;
    }
    const [row] = await database
      .select()
      .from(cliToken)
      .where(and(eq(cliToken.token_sha256, tokenHash(token)), eq(cliToken.kind, kind)))
      .limit(1);
    return row;
  };

  /** The first pair for one approved device grant. */
  const issueFamily = async (input: { userId: string; organizationId: string }) => {
    const familyId = newId();
    const pair = await database.transaction(async (tx) => {
      await tx
        .insert(cliTokenFamily)
        .values({ id: familyId, user_id: input.userId, organization_id: input.organizationId });
      return insertPair(tx, { familyId, ...input });
    });
    void maybePrune();
    return pair;
  };

  /**
   * Rotates a refresh token. A token that was already used revokes the whole
   * family before it is refused, so replay cannot be hidden by a race.
   */
  const rotate = async (refreshToken: string): Promise<CliTokenPair> => {
    const located = await locateFamily(refreshToken);
    if (!located) {
      throw invalidGrant();
    }
    const outcome = await database.transaction(async (tx) => {
      const [family] = await tx
        .select({ revoked_at: cliTokenFamily.revoked_at })
        .from(cliTokenFamily)
        .where(eq(cliTokenFamily.id, located.family_id))
        .for('update')
        .limit(1);
      if (!family || family.revoked_at !== null) {
        return { status: 'refused' } as const;
      }
      const [row] = await tx
        .select()
        .from(cliToken)
        .where(and(eq(cliToken.id, located.id), isNull(cliToken.revoked_at)))
        .for('update')
        .limit(1);
      if (!row) {
        return { status: 'refused' } as const;
      }
      if (row.used_at !== null) {
        await revokeFamily(tx, row.family_id);
        return { status: 'refused' } as const;
      }
      if (row.expires_at.getTime() <= Date.now()) {
        return { status: 'refused' } as const;
      }
      if (!(await membershipExists(tx, row.user_id, row.organization_id))) {
        await revokeFamily(tx, row.family_id);
        return { status: 'refused' } as const;
      }
      await tx
        .update(cliToken)
        .set({ used_at: new Date() })
        .where(and(eq(cliToken.id, row.id), isNull(cliToken.used_at)));
      return {
        status: 'issued',
        pair: await insertPair(tx, {
          familyId: row.family_id,
          userId: row.user_id,
          organizationId: row.organization_id,
        }),
      } as const;
    });
    if (outcome.status === 'refused') {
      throw invalidGrant();
    }
    void maybePrune();
    return outcome.pair;
  };

  /** Ends the family a refresh token belongs to; an unknown token changes nothing. */
  const revoke = async (refreshToken: string) => {
    const located = await locateFamily(refreshToken);
    if (!located) {
      return;
    }
    await database.transaction(async (tx) => {
      const [family] = await tx
        .select({ revoked_at: cliTokenFamily.revoked_at })
        .from(cliTokenFamily)
        .where(eq(cliTokenFamily.id, located.family_id))
        .for('update')
        .limit(1);
      if (family) {
        await revokeFamily(tx, located.family_id);
      }
    });
  };

  /** Ends a user's CLI logins and open device codes, for example after a password reset. */
  const revokeUser = async (userId: string) => {
    await database.transaction(async (tx) => {
      const families = await tx
        .select({ id: cliTokenFamily.id })
        .from(cliTokenFamily)
        .where(and(eq(cliTokenFamily.user_id, userId), isNull(cliTokenFamily.revoked_at)))
        .orderBy(cliTokenFamily.id)
        .for('update');
      for (const family of families) {
        await revokeFamily(tx, family.id);
      }
      // An approved code not yet exchanged would otherwise mint a new family.
      await tx.delete(deviceCode).where(eq(deviceCode.user_id, userId));
    });
  };

  /**
   * Refuses unknown, expired or revoked tokens and a membership that has since
   * been removed, and answers the membership role read from `auth.member`. This
   * is the verifier FOUND-231c wires into requests.
   */
  const verifyAccessToken = async (token: string): Promise<CliPrincipal> => {
    const row = await findToken(token, 'access');
    if (!row || row.revoked_at !== null || row.expires_at.getTime() <= Date.now()) {
      throw invalidToken();
    }
    const role = await requireMembership(database, row.user_id, row.organization_id);
    return { user_id: row.user_id, org_id: row.organization_id, role };
  };

  return { issueFamily, rotate, revoke, revokeUser, verifyAccessToken };
};
