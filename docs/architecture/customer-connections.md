# Connections

A connection is a stored value, such as an API key or OAuth token, that an
organization lets trials use when they exercise its interface. The code lives in
`apps/api/src/connections` and `apps/api/src/evals/executions/controller/credentials.ts`;
the schemas are in `packages/contracts/src/connections.schema.ts`.

## Kinds

- `static`: named fields, at most 16 fields and 64 KiB.
- `oauth2`: `authorization_code`, `device_code` or `client_credentials`. With no
  `client_id`, the API discovers the MCP server's OAuth settings.

Every connection lists `destinations`: up to 16 exact HTTPS origins its values
may be sent to.

## API and CLI

Routes are under `/v1/orgs/:orgId/connections`. Members can list and read;
admins can create, replace (`PUT`), disable (`DELETE`) and start or poll OAuth.
Writes carry `expected_revision` and fail with `409 CONNECTION_CHANGED` on a
mismatch.

The CLI is `malm connections list|add|replace|delete|authorize`. Values come
from an environment variable or stdin, never from arguments.

## Encryption

Values are encrypted with AES-256-GCM, bound to `[org_id, id, revision]`
(`connections/encryption.ts`). The key file at `CONNECTION_KEYS_FILE` is JSON
`{ "active": "<id>", "keys": { "<id>": "<64 hex>" } }`. Startup fails if it is
not a regular file, is over 16 KiB, or is readable by group or others. With no
key file, connection routes return `503 CONNECTION_UNAVAILABLE`.

The stored payload keeps up to 128 earlier values so that old values are still
redacted from reports and publications.

## Use in a trial

1. An `eval.json` `env` entry names a field: `{ "kind": "connection", "name": "…", "field": "…" }`.
   `malm eval setup` pins the connection's `id` and `revision`.
2. When the trial starts, the controller reads that exact revision in the
   organization's scope and decrypts it with its own key file.
3. The value goes into the trial's environment and its redaction list, and the
   trial's network opens only to the connection's destinations.

Only active `static` connections reach trials; the controller's database policy
enforces this. `oauth2` tokens are refreshed by the API and used for redaction.

## Replace and disconnect

Replacing bumps the revision and re-encrypts. Evaluations pinned to the old
revision fail with `CONNECTION_CHANGED` until `malm eval setup` pins again.
Deleting disables the connection for future trials; it does not revoke access at
the provider or stop work already running.

## Configuration

Helm: `connections.existingSecret` or `connections.key`, and
`api.connectionOauthRedirectUri` (`https://…/v1/connections/oauth/callback`).
The API, report publisher and controller each need the key file.
