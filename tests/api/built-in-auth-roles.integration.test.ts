import { expect, test } from 'vitest';
import { sql } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { errorResponseSchema } from './built-in-auth.schema.ts';
import { checkRuntimeRole, inOrganization } from '../../apps/api/src/database/client.ts';
import { createBuiltInAuth } from '../../apps/api/src/auth/built-in/index.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useBuiltInAuthServer,
  url,
  baseUrl,
  secret,
  suffix,
  outbound,
  fixture,
  roleUrl,
  post,
  signUp,
  createOrganizationFor,
  setActiveOrganization,
} from './built-in-auth.fixture.ts';

useBuiltInAuthServer();

test.skipIf(!dbUrl)(
  'organizations created through Better Auth link to product organizations',
  async () => {
    const { db, builtInAuth } = fixture();
    const userA = await signUp('a');
    const userB = await signUp('b');
    const orgA = await createOrganizationFor(
      userA.user.id,
      `Found230a A ${suffix}`,
      `found230a-a-${suffix}`,
    );
    const orgB = await createOrganizationFor(
      userB.user.id,
      `Found230a B ${suffix}`,
      `found230a-b-${suffix}`,
    );

    const linked = await db.execute<{ id: string; name: string }>(
      sql`SELECT o.id, a.name FROM malm.organizations o
        JOIN auth.organization a ON a.id = o.id
        WHERE o.id IN (${orgA.id}::uuid, ${orgB.id}::uuid) ORDER BY a.name`,
    );
    expect(linked.rows).toStrictEqual([
      { id: orgA.id, name: `Found230a A ${suffix}` },
      { id: orgB.id, name: `Found230a B ${suffix}` },
    ]);

    await setActiveOrganization(userA.token, orgA.id);
    await setActiveOrganization(userB.token, orgB.id);

    const principalA = await builtInAuth.resolvePrincipal(
      new Headers({ authorization: `Bearer ${userA.token}` }),
    );
    expect(principalA).toStrictEqual({
      actor: { kind: 'user', id: userA.user.id },
      org_id: orgA.id,
      organization_name: `Found230a A ${suffix}`,
    });
    const principalB = await builtInAuth.resolvePrincipal(
      new Headers({ authorization: `Bearer ${userB.token}` }),
    );
    expect(principalB).toStrictEqual({
      actor: { kind: 'user', id: userB.user.id },
      org_id: orgB.id,
      organization_name: `Found230a B ${suffix}`,
    });

    const tampered = await post(
      'organization/set-active',
      { organizationId: orgB.id },
      { token: userA.token },
    );
    expect({
      status: tampered.status,
      code: errorResponseSchema.parse(tampered.body).code,
    }).toStrictEqual({ status: 403, code: 'USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION' });

    // A session row that names another organization must not become a principal.
    await db.execute(
      sql`UPDATE auth.session SET active_organization_id = ${orgB.id} WHERE token = ${userA.token}`,
    );
    await expect(
      builtInAuth.resolvePrincipal(new Headers({ authorization: `Bearer ${userA.token}` })),
    ).rejects.toMatchObject({ status: 403, code: 'ORG_MEMBERSHIP_REQUIRED' });
    await db.execute(
      sql`UPDATE auth.session SET active_organization_id = ${orgA.id} WHERE token = ${userA.token}`,
    );
  },
);

test.skipIf(!dbUrl)(
  'a product organization lost to a failed create hook is relinked when the principal resolves',
  async () => {
    const { db, runtime, builtInAuth } = fixture();
    const user = await signUp('relink');
    const org = await createOrganizationFor(
      user.user.id,
      `Found230a Relink ${suffix}`,
      `found230a-relink-${suffix}`,
    );
    await setActiveOrganization(user.token, org.id);
    await db.execute(sql`DELETE FROM malm.organizations WHERE id = ${org.id}::uuid`);

    const principal = await builtInAuth.resolvePrincipal(
      new Headers({ authorization: `Bearer ${user.token}` }),
    );
    expect(principal).toStrictEqual({
      actor: { kind: 'user', id: user.user.id },
      org_id: org.id,
      organization_name: `Found230a Relink ${suffix}`,
    });
    const relinked = await db.execute<{ id: string }>(
      sql`SELECT id FROM malm.organizations WHERE id = ${org.id}::uuid`,
    );
    expect(relinked.rows).toStrictEqual([{ id: org.id }]);

    const organization = await inOrganization(runtime, principal, (_client, current) =>
      Promise.resolve(current),
    );
    expect(organization).toStrictEqual({ id: org.id, status: 'active' });
  },
);

test.skipIf(!dbUrl)(
  'the API reads only the principal organization through inOrganization',
  async () => {
    const { db, runtime, builtInAuth } = fixture();
    const ownerA = await signUp('scope-a');
    const ownerB = await signUp('scope-b');
    const orgA = await createOrganizationFor(
      ownerA.user.id,
      `Found230a Scope A ${suffix}`,
      `found230a-scope-a-${suffix}`,
    );
    const orgB = await createOrganizationFor(
      ownerB.user.id,
      `Found230a Scope B ${suffix}`,
      `found230a-scope-b-${suffix}`,
    );
    await setActiveOrganization(ownerA.token, orgA.id);
    await setActiveOrganization(ownerB.token, orgB.id);

    const evaluationA = uuid();
    const evaluationB = uuid();
    for (const [id, orgId] of [
      [evaluationA, orgA.id],
      [evaluationB, orgB.id],
    ] as const) {
      await db.execute(
        sql`INSERT INTO malm.evaluations(id, org_id, config, created_by_kind, created_by_id)
          VALUES (${id}, ${orgId}, ${JSON.stringify({ evaluation_id: id })}::jsonb, 'api-key', 'found230a-test')`,
      );
    }
    const principal = await builtInAuth.resolvePrincipal(
      new Headers({ authorization: `Bearer ${ownerA.token}` }),
    );
    const visible = await inOrganization(runtime, principal, async (tx) =>
      (await tx.execute<{ id: string }>(sql`SELECT id FROM malm.evaluations ORDER BY id`)).rows.map(
        (row) => row.id,
      ),
    );
    expect(visible).toStrictEqual([evaluationA]);
  },
);

test.skipIf(!dbUrl)('the product API role cannot read auth credentials or sessions', async () => {
  const { db, runtime } = fixture();
  const columns = await db.execute<{ data_type: string }>(
    sql`SELECT data_type FROM information_schema.columns WHERE table_schema = 'auth' AND table_name = 'session' AND column_name = 'expires_at'`,
  );
  expect(columns.rows).toStrictEqual([{ data_type: 'timestamp with time zone' }]);
  await expect(runtime.execute(sql`SELECT 1 FROM auth.account LIMIT 1`)).rejects.toMatchObject({
    cause: { code: '42501' },
  });
  await expect(runtime.execute(sql`SELECT 1 FROM auth.session LIMIT 1`)).rejects.toMatchObject({
    cause: { code: '42501' },
  });
});

const authGrantMessage = (offenders: string[]) =>
  `Only malm_auth may access the auth schema; found: ${offenders.join(', ')}. Revoke the listed privileges and role memberships, and give any listed object back to the superuser migrator (ALTER ... OWNER TO); built-in identity tables rely on grants, not row-level security.`;

const expectAuthGrantRefusal = async (offenders: string[]) => {
  const { runtime } = fixture();
  await expect(checkRuntimeRole(runtime)).rejects.toThrow(authGrantMessage(offenders));
};

test.skipIf(!dbUrl)('the migrated database passes the runtime role check', async () => {
  const { runtime } = fixture();
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)(
  'checkRuntimeRole refuses a table grant to malm_api on the auth schema',
  async () => {
    const { db, runtime } = fixture();
    try {
      await db.execute(sql`GRANT SELECT ON auth."user" TO malm_api`);
      await expectAuthGrantRefusal(['malm_api: SELECT on auth.user']);
    } finally {
      await db.execute(sql`REVOKE SELECT ON auth."user" FROM malm_api`);
    }
    await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
  },
);

test.skipIf(!dbUrl)('checkRuntimeRole refuses PUBLIC usage on the auth schema', async () => {
  const { db, runtime } = fixture();
  try {
    await db.execute(sql`GRANT USAGE ON SCHEMA auth TO PUBLIC`);
    await expectAuthGrantRefusal(['PUBLIC: USAGE on auth']);
  } finally {
    await db.execute(sql`REVOKE USAGE ON SCHEMA auth FROM PUBLIC`);
  }
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)(
  'checkRuntimeRole refuses a column grant to malm_api on an auth table',
  async () => {
    const { db, runtime } = fixture();
    try {
      await db.execute(sql`GRANT SELECT (id) ON auth.session TO malm_api`);
      await expectAuthGrantRefusal(['malm_api: SELECT on auth.session.id']);
    } finally {
      await db.execute(sql`REVOKE SELECT (id) ON auth.session FROM malm_api`);
    }
    await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
  },
);

test.skipIf(!dbUrl)(
  'checkRuntimeRole refuses the default PUBLIC EXECUTE on an auth function',
  async () => {
    const { db, runtime } = fixture();
    try {
      await db.execute(sql`DROP FUNCTION IF EXISTS auth.probe()`);
      await db.execute(
        sql`CREATE FUNCTION auth.probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
      );
      await expectAuthGrantRefusal(['PUBLIC: EXECUTE on auth.probe(...)']);
    } finally {
      await db.execute(sql`DROP FUNCTION IF EXISTS auth.probe()`);
    }
    await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
  },
);

test.skipIf(!dbUrl)(
  'checkRuntimeRole refuses a grant to malm_controller on the auth schema',
  async () => {
    const { db, runtime } = fixture();
    try {
      await db.execute(sql`GRANT SELECT ON auth."user" TO malm_controller`);
      await expectAuthGrantRefusal(['malm_controller: SELECT on auth.user']);
    } finally {
      await db.execute(sql`REVOKE SELECT ON auth."user" FROM malm_controller`);
    }
    await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
  },
);

test.skipIf(!dbUrl)('an extra grant to malm_auth does not trip the check', async () => {
  const { db, runtime } = fixture();
  try {
    await db.execute(sql`GRANT UPDATE (id) ON auth."user" TO malm_auth`);
    await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
  } finally {
    await db.execute(sql`REVOKE UPDATE (id) ON auth."user" FROM malm_auth`);
  }
});

test.skipIf(!dbUrl)('checkRuntimeRole refuses membership in malm_auth', async () => {
  const { db, runtime } = fixture();
  try {
    await db.execute(sql`GRANT malm_auth TO malm_controller`);
    await expectAuthGrantRefusal(['malm_controller: member of malm_auth']);
  } finally {
    await db.execute(sql`REVOKE malm_auth FROM malm_controller`);
  }
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)('checkRuntimeRole refuses membership in pg_read_all_data', async () => {
  const { db, runtime } = fixture();
  try {
    await db.execute(sql`GRANT pg_read_all_data TO malm_controller`);
    await expectAuthGrantRefusal(['malm_controller: member of pg_read_all_data']);
  } finally {
    await db.execute(sql`REVOKE pg_read_all_data FROM malm_controller`);
  }
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)('checkRuntimeRole refuses membership in pg_write_all_data', async () => {
  const { db, runtime } = fixture();
  try {
    await db.execute(sql`GRANT pg_write_all_data TO malm_controller`);
    await expectAuthGrantRefusal(['malm_controller: member of pg_write_all_data']);
  } finally {
    await db.execute(sql`REVOKE pg_write_all_data FROM malm_controller`);
  }
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)('checkRuntimeRole refuses membership in a superuser role', async () => {
  const { db, runtime } = fixture();
  // The superuser role differs by environment, so grant the connection's own role
  // instead of hard-coding it.
  const current = await db.execute<{ name: string; quoted: string }>(
    sql`SELECT current_user::text AS name, quote_ident(current_user::text) AS quoted`,
  );
  const row = current.rows[0];
  expect.assert(row);
  const { name, quoted } = row;
  try {
    await db.execute(sql.raw(`GRANT ${quoted} TO malm_controller`));
    await expectAuthGrantRefusal([`malm_controller: member of ${name}`]);
  } finally {
    await db.execute(sql.raw(`REVOKE ${quoted} FROM malm_controller`));
  }
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)('checkRuntimeRole refuses an auth table owned by a non-superuser', async () => {
  const { db, runtime } = fixture();
  try {
    await db.execute(sql`ALTER TABLE auth.session OWNER TO malm_controller`);
    // ALTER TABLE ... OWNER TO also changes the owner of the table's indexes, so
    // several `owns auth.session*` offenders appear; assert the table is named.
    await expect(checkRuntimeRole(runtime)).rejects.toThrow(/malm_controller: owns auth\.session/u);
  } finally {
    await db.execute(sql`ALTER TABLE auth.session OWNER TO CURRENT_USER`);
  }
  await expect(checkRuntimeRole(runtime)).resolves.toBeUndefined();
});

test.skipIf(!dbUrl)('Better Auth telemetry is disabled and makes no outbound call', () => {
  const { builtInAuth } = fixture();
  expect(builtInAuth.auth.options.telemetry).toStrictEqual({ enabled: false });
  expect(outbound).toStrictEqual([]);
});

test.skipIf(!dbUrl)('built-in auth requires the restricted malm_auth role', async () => {
  if (!url) {
    return;
  }
  await expect(
    createBuiltInAuth({ databaseUrl: roleUrl(url, 'malm_api'), secret, baseUrl }),
  ).rejects.toThrow('This service requires its restricted database role (malm_auth).');
  const accepted = await createBuiltInAuth({
    databaseUrl: roleUrl(url, 'malm_auth'),
    secret,
    baseUrl,
  });
  await accepted.close();
});
