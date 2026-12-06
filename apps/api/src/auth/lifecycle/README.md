# Organization lifecycle and connections

Product admission requires an active organization. Organization status persists until a trusted operator changes it. The API does not poll any identity provider for organization status.

Run `src/auth/lifecycle/main.ts` with an explicit `ORGANIZATION_ACTION` (`suspend` or `resume`), `ORG_ID` and `POLICY_DATABASE_URL` for the restricted `malm_operator` role. Keep policy credentials off customer API and worker processes.

- `suspend` sets the organization `status` to `suspended`.
- `resume` restores `status` to `active`.
- Both require the organization's id as `ORG_ID`. The API uses the persisted organization status for admission.

Customers manage connections with `malm connections list`, `add`, `replace` and `delete`. A single-value credential is a connection with one `value` field; `add` and `replace` read it from the local environment with `--value-env NAME` or from an approved stdin pipe, never from an argument. Browser sign-in requires an organization owner or admin for writes. An organization API key can also write. The API encrypts those values in the connection store: writes enter the organization's tenant transaction, carry a revision check and retire the previous version. Store-backed pins read the exact pinned revision from the encrypted connection store using the protected `CONNECTION_KEYS_FILE`.

The publication reader resolves redaction values from the execution's own connections: the published execution's frozen config names each connection, and the reader accepts only a pinned revision whose `status` is `active`, whose `kind` is `static`, whose `auth.fields` include the referenced field and whose `destinations` include the approved origin. Do not expose the resolver to customer keys or give trial workers vault credentials. The reader never substitutes new values or replays trials. A credential already passed into a running test process needs explicit provider revocation; database rotation cannot erase that process's memory.
