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

Only active `static` and `oauth2` connections reach trials; the controller's
database policy enforces this. An `oauth2` connection supplies the bearer token
of an HTTP MCP trial whose MCP URL origin is one of its destinations. At trial
start the controller refreshes a token that expires within the trial's timeout
(20 minutes plus 15 seconds, as no trial timeout exists yet) and stores the rotated tokens through the same
guarded update as the API. It may update only the token columns of active
`oauth2` rows in its own organization. A failed refresh refuses the trial with
`CONNECTION_RECONNECT_REQUIRED`. The token goes into the same environment
variable and redaction list as a static value.

## Replace and disconnect

Replacing bumps the revision and re-encrypts. Evaluations pinned to the old
revision fail with `CONNECTION_CHANGED` until `malm eval setup` pins again.
Deleting disables the connection for future trials; it does not revoke access at
the provider or stop work already running.

## Configuration

Helm: `connections.existingSecret` or `connections.key`, and
`api.connectionOauthRedirectUri` (`https://…/v1/connections/oauth/callback`).
The local server (`api.localPlanSecrets`) may instead use a loopback
`http://127.0.0.1:<port>` callback (RFC 8252); `malm server up` sets it. The API
refuses http on any other deployment, and a loopback callback registers a native
client dynamically instead of publishing a client metadata document.
The API, report publisher and controller each need the key file.
