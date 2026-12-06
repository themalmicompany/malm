import { relations } from 'drizzle-orm';
import { bigint, boolean, index, integer, pgSchema, text, timestamp } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * Better Auth identity tables live in their own Postgres schema. The product API
 * role gets no access here; the restricted `malm_auth` role owns the integration
 * and grants in the migration.
 *
 * Properties are snake_case like the `malm` schemas, so `index.ts` maps every
 * Better Auth field name to its column name. A new column needs a matching mapping.
 */
export const auth = pgSchema('auth');

export const user = auth.table('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  email_verified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updated_at: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const session = auth.table(
  'session',
  {
    id: text('id').primaryKey(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    ip_address: text('ip_address'),
    user_agent: text('user_agent'),
    user_id: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    active_organization_id: text('active_organization_id'),
  },
  (table) => [index('session_user_id_idx').on(table.user_id)],
);

export const account = auth.table(
  'account',
  {
    id: text('id').primaryKey(),
    account_id: text('account_id').notNull(),
    provider_id: text('provider_id').notNull(),
    user_id: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    access_token: text('access_token'),
    refresh_token: text('refresh_token'),
    id_token: text('id_token'),
    access_token_expires_at: timestamp('access_token_expires_at', { withTimezone: true }),
    refresh_token_expires_at: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('account_user_id_idx').on(table.user_id)],
);

export const verification = auth.table(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

export const organization = auth.table('organization', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  logo: text('logo'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull(),
  metadata: text('metadata'),
});

export const member = auth.table(
  'member',
  {
    id: text('id').primaryKey(),
    organization_id: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    user_id: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').default('member').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    index('member_organization_id_idx').on(table.organization_id),
    index('member_user_id_idx').on(table.user_id),
  ],
);

export const invitation = auth.table(
  'invitation',
  {
    id: text('id').primaryKey(),
    organization_id: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role'),
    status: text('status').default('pending').notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    inviter_id: text('inviter_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [
    index('invitation_organization_id_idx').on(table.organization_id),
    index('invitation_email_idx').on(table.email),
  ],
);

/**
 * RFC 8628 device authorization codes for CLI login. The device-authorization
 * plugin owns creation, expiry and polling; `organization_id` is our addition,
 * written only by the CLI approval endpoint when the signed-in user picks the
 * one organization the issued tokens are bound to.
 */
export const deviceCode = auth.table(
  'device_code',
  {
    id: text('id').primaryKey(),
    device_code: text('device_code').notNull().unique(),
    user_code: text('user_code').notNull().unique(),
    user_id: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    last_polled_at: timestamp('last_polled_at', { withTimezone: true }),
    polling_interval: integer('polling_interval'),
    client_id: text('client_id'),
    scope: text('scope'),
    organization_id: text('organization_id'),
  },
  (table) => [
    index('device_code_user_id_idx').on(table.user_id),
    index('device_code_expires_at_idx').on(table.expires_at),
  ],
);

/**
 * One CLI token family, started by one device grant and shared by every pair
 * rotated from it. Revocation is recorded here first, so a rotation racing a
 * logout cannot issue a pair after the family was revoked.
 */
export const cliTokenFamily = auth.table('cli_token_family', {
  id: text('id').primaryKey(),
  user_id: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  organization_id: text('organization_id').notNull(),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * One CLI credential: an access token (one hour) or a refresh token (30 days).
 * Only the SHA-256 hash of the raw token is stored. Every token belongs to a
 * family started by one device grant, so a reused refresh token can revoke the
 * whole family.
 */
export const cliToken = auth.table(
  'cli_token',
  {
    id: text('id').primaryKey(),
    family_id: text('family_id')
      .notNull()
      .references(() => cliTokenFamily.id, { onDelete: 'cascade' }),
    user_id: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    organization_id: text('organization_id').notNull(),
    kind: text('kind').$type<'access' | 'refresh'>().notNull(),
    token_sha256: text('token_sha256').notNull().unique(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    used_at: timestamp('used_at', { withTimezone: true }),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('cli_token_family_id_idx').on(table.family_id),
    index('cli_token_user_id_idx').on(table.user_id),
    index('cli_token_expires_at_idx').on(table.expires_at),
  ],
);

/**
 * Organization API keys from `@better-auth/api-key`. `reference_id` is the
 * Better Auth organization id and `key` holds only the SHA-256 hash; `prefix`
 * and `start` are the only readable parts of the value. The product API never
 * reads this table: the auth pool verifies the key and returns a principal.
 */
export const apikey = auth.table(
  'apikey',
  {
    id: text('id').primaryKey(),
    config_id: text('config_id').notNull(),
    name: text('name'),
    start: text('start'),
    reference_id: text('reference_id').notNull(),
    prefix: text('prefix'),
    key: text('key').notNull(),
    refill_interval: integer('refill_interval'),
    refill_amount: integer('refill_amount'),
    last_refill_at: timestamp('last_refill_at', { withTimezone: true }),
    enabled: boolean('enabled').notNull(),
    rate_limit_enabled: boolean('rate_limit_enabled').notNull(),
    rate_limit_time_window: integer('rate_limit_time_window'),
    rate_limit_max: integer('rate_limit_max'),
    request_count: integer('request_count').notNull(),
    remaining: integer('remaining'),
    last_request: timestamp('last_request', { withTimezone: true }),
    expires_at: timestamp('expires_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    permissions: text('permissions'),
    metadata: text('metadata'),
  },
  (table) => [
    index('apikey_config_id_idx').on(table.config_id),
    index('apikey_reference_id_idx').on(table.reference_id),
    index('apikey_key_idx').on(table.key),
  ],
);

/** Better Auth's database rate-limit store, shared by every API instance. */
export const rateLimit = auth.table('rate_limit', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  last_request: bigint('last_request', { mode: 'number' }).notNull(),
});

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  members: many(member),
  invitations: many(invitation),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.user_id], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.user_id], references: [user.id] }),
}));

export const organizationRelations = relations(organization, ({ many }) => ({
  members: many(member),
  invitations: many(invitation),
}));

export const memberRelations = relations(member, ({ one }) => ({
  organization: one(organization, {
    fields: [member.organization_id],
    references: [organization.id],
  }),
  user: one(user, { fields: [member.user_id], references: [user.id] }),
}));

export const invitationRelations = relations(invitation, ({ one }) => ({
  organization: one(organization, {
    fields: [invitation.organization_id],
    references: [organization.id],
  }),
  user: one(user, { fields: [invitation.inviter_id], references: [user.id] }),
}));

/** Model keys Better Auth's Drizzle adapter looks up; relations are excluded. */
export const authTables = {
  user,
  session,
  account,
  verification,
  organization,
  member,
  invitation,
  deviceCode,
  apikey,
  rateLimit,
};

/** Relational schema for `drizzle(pool, { schema })`; sessions join `user` on read. */
export const authSchema = {
  ...authTables,
  userRelations,
  sessionRelations,
  accountRelations,
  organizationRelations,
  memberRelations,
  invitationRelations,
};

/** The auth pool's Drizzle database, shared by the instance and its helpers. */
export type AuthDatabase = NodePgDatabase<typeof authSchema>;

/** A transaction on the auth pool; helpers take either form. */
export type AuthTransaction = Parameters<Parameters<AuthDatabase['transaction']>[0]>[0];
