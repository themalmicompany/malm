# Secrets

A secret is a stored value, such as an API key or OAuth token, that an
organization lets trials use when they exercise its interface. The code lives in
`apps/api/src/secrets` and `apps/api/src/evals/executions/controller/credentials.ts`;
the schemas are in `packages/contracts/src/secrets.schema.ts`.

## Kinds

A secret holds one value of at most 16 KiB.

- `static`: the value is the credential.
- `oauth2`: `authorization_code`, `device_code` or `client_credentials`. With no
  `client_id`, the API discovers the MCP server's OAuth settings. The value is
  the OAuth client secret, when the client authenticates; the tokens the
  sign-in returns are stored with it and never shown.

A `trial` secret lists `destinations`: up to 16 exact HTTPS origins its value
may be sent to. `model` and `sandbox` secrets have none.

## API and CLI

Routes are under `/v1/orgs/:orgId/secrets`. Members can list and read;
admins can create, replace (`PUT`), disable (`DELETE`) and start or poll OAuth.
Writes carry `expected_revision` and fail with `409 SECRET_CHANGED` on a
mismatch.

The CLI is `malm secrets list|add|replace|delete|authorize`. Values come
from an environment variable or stdin, never from arguments.

## Encryption

Values are encrypted with AES-256-GCM, bound to `[org_id, id, revision]`
(`secrets/encryption.ts`). The key file at `CONNECTION_KEYS_FILE` is JSON
`{ "active": "<id>", "keys": { "<id>": "<64 hex>" } }`. Startup fails if it is
not a regular file, is over 16 KiB, or is readable by group or others. With no
key file, secret routes return `503 SECRET_UNAVAILABLE`.

The stored payload keeps up to 128 earlier values so that old values are still
redacted from reports and publications.

## Use in a trial

1. An `eval.json` `env` entry names a secret: `{ "secret": "…" }`.
   `malm eval setup` pins the secret's `id` and `revision`.
2. When the trial starts, the controller reads that exact revision in the
   organization's scope and decrypts it with its own key file.
3. The value goes into the trial's environment and its redaction list, and the
   trial's network opens only to the secret's destinations.

Only active `static` and `oauth2` secrets reach trials; the controller's
database policy enforces this. An `oauth2` secret supplies the bearer token
of an HTTP MCP trial whose MCP URL origin is one of its destinations. At trial
start the controller refreshes a token that expires within the trial's timeout
(20 minutes plus 15 seconds, as no trial timeout exists yet) and stores the rotated tokens through the same
guarded update as the API. It may update only the token columns of active
`oauth2` rows in its own organization. A failed refresh refuses the trial with
`SECRET_RECONNECT_REQUIRED`. The token goes into the same environment
variable and redaction list as a static value.

## Replace and disconnect

Replacing bumps the revision and re-encrypts. Evaluations pinned to the old
revision fail with `SECRET_CHANGED` until `malm eval setup` pins again.
Deleting disables the secret for future trials; it does not revoke access at
the provider or stop work already running.

## Configuration

Helm: `secretKeys.existingSecret` or `secretKeys.key`, and
`api.secretOauthRedirectUri` (`https://…/v1/secrets/oauth/callback`).
The local server (`api.localPlanSecrets`) may instead use a loopback
`http://127.0.0.1:<port>` callback (RFC 8252); `malm server up` sets it. The API
refuses http on any other deployment, and a loopback callback registers a native
client dynamically instead of publishing a client metadata document.
The API, report publisher and controller each need the key file.
