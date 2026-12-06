---
name: malm-eval-setup
description: Interview the user, then author or repair a Malm eval.json, requirements, named connection references and explicit input inventory, and synchronize it with the Malm server. Use for missing or invalid configuration or changed evaluation inputs; use malm-evaluation for execution, observation and results.
---

# Set up an eval

The outcome is a valid eval definition on the Malm server, with sealed inputs and its returned eval ID. The guide with full examples per interface is https://docs.malmhq.com/guides/set-up-an-eval.md. Setup does not run a trial or prove live model access.

Read [the generated configuration schema](references/eval-config.schema.json) for exact fields and structure. The runtime schema remains authoritative, including server restrictions that JSON Schema cannot fully express. The `setup --init` starter is a template with placeholder company, MCP server and tool names plus one scenario and observable success criteria; replace them with the user's own supported target. The starter runs Claude Code with `claude-sonnet-5-5`; the Malm server needs `ANTHROPIC_API_KEY` set, and the MCP URL and tool name are placeholders to replace. The local server runs only Claude Code today. Initialization makes no model calls, but execution may incur charges.

The `$schema` key is the only version marker; `$schema` points at `https://malmhq.com/schemas/eval/v1.json`. It is an authoring hint: synchronization keeps it in your file and strips it from the stored definition and its hashes. Never write a `schema_version` key.

Before the first step, run `malm server status`; if `malm` is missing or rejects the command, follow [the CLI management Skill](../malm-cli-management/SKILL.md).

1. Interview the user a few questions at a time, offering sensible defaults, and never invent answers:
   - the company and product;
   - the agent interface: a CLI, an MCP server (remote URL or local command) or a plugin (Claude Code, Codex or OpenCode);
   - where it comes from: package and exact version (npm, PyPI, Go, crates.io), a download URL with its sha256, or a local file;
   - which agents and models to compare;
   - 1 to 3 tasks in a real user's words, and how to tell each one succeeded;
   - whether the product needs tokens (see Customer connections below);
   - repetitions (1 for a first run).
   Before writing checks, look up the interface's real commands, flags or tools from its help, README or tool list; do not guess them. Read the user's product evidence and define bounded scenarios. Requirements should verify observable interface behavior; keep those deterministic checks separate from AI-reviewed expectations.
2. Use `malm eval setup --init` only to explicitly create the local starter and install project Skills. It is offline and refuses existing configurations. For an existing or custom evaluation, author the file directly; ordinary setup repairs Skills only after a configuration exists. Author eval.json with its human-readable `name`; omit `evaluation_id` in a new file; setup records the server-generated UUID and connection pins in `.malm/eval.lock.json` after synchronization. Never invent product capabilities or silently weaken requirements to pass.
3. Use `env: { KEY_NAME: { "kind": "connection", "name": "name", "field": "value" } }` for named credentials and settings. Model calls use the operator model gateway, so declare the model key name but never supply a provider key. For other target credentials, ask an organization admin to store the value in a connection whose only field is `value`: `malm connections add NAME --destination HTTPS_ORIGIN --value-env STRIPE_KEY` reads it from their local environment (or pipe one raw value with `--secret-stdin`), then reference `{ "kind": "connection", "name": "NAME", "field": "value" }` in `env`. For a host environment value use `{ "kind": "env", "from_env": "NAME" }`. `malm connections replace NAME --value-env STRIPE_KEY` rotates the value and `malm connections delete NAME` blocks future delivery. Never put a credential value on the command line or echo it. Never migrate a local `.env` file wholesale. No local model login or credentials should be uploaded.
4. Select inputs explicitly relative to the configuration directory. Use `--input-manifest ./inputs.json` with `{ "files": ["fixtures/example.json"] }`, or repeat `--input <path>`. Do not combine them. The manifest filename is relative to cwd; its entries are relative to eval.json, not to the manifest. A declared `local` source file is also included. Directories, archives of the workspace, `.env`, `.git`, login/credential files, links and escaping host paths are not an upload workflow. Limits are 32 files, 8 MiB each and 64 MiB total. Other source, dependency and agent combinations still require backend support.
5. For first-time access, follow [the CLI management Skill](../malm-cli-management/SKILL.md). On an API with browser login, the user runs `malm --profile <profile> login` and approves the sign-in for the intended organization. Unattended agents receive `MALM_API_KEY` through an approved secret environment. Verify with `whoami` using the same origin, profile and organization, then show the user the file, and after their review synchronize the configuration and inventory:

```sh
malm --json eval setup --config ./eval.json --input-manifest ./inputs.json
```

Retain the returned eval ID and the `.malm/eval.lock.json` entry. Setup records the eval ID and connection pins in that lock file (committed with `eval.json`) and uses revision checks for updates; `eval.json` is never rewritten. If another client changed the revision or stored definition, setup reports `SETUP_CONFLICT`: read the newer definition with `malm eval show --evaluation <id>` and show the user what changed, then delete the retained `.malm/<config>.lock.pending` receipt, remove that configuration's entry from `.malm/eval.lock.json`, then run `malm eval setup --evaluation <id>` to update the existing evaluation instead of overwriting it. If the server no longer returns that evaluation, remove the entry and run `malm eval setup` without `--evaluation` to create a new evaluation instead. Do not resume a receipt after a conflict.

Errors identify the failed stage and safe field/file when known. Follow structured `next_action.argv` in its `cwd`; preserve account/profile/origin. No lock entry or pending operation means no resumable request has been established.

An uncertain setup retains a `.malm/<config>.lock.pending` operation file beside that configuration. Repeat exactly the same configuration and inputs with `--resume`. If definition creation lost its response, use `malm eval list` to locate the existing definition, then add `--evaluation <id>` when resuming; never create a replacement automatically. Do not edit or delete the lock or pending files to bypass recovery checks.

Setup reports `synchronized`, meaning configuration and declared inputs were sealed, not that execution credentials or capacity are proven. After setup succeeds, hand off to `malm-evaluation` to preview the saved revision and obtain authorization for execution. Setup does not install or launch containers.

## Customer connections

- Server evaluations resolve target credentials from static connections. Reference a field with `env.EXAMPLE_KEY: { "kind": "connection", "name": "example-test", "field": "api_key" }`. For credential files add `file_path: "/home/malm/.config/example/auth.json"`. Use the field name `value` for a single-value connection.
- Guided setup reuses matching connections or offers hidden credential entry. Unattended setup reports unresolved requirements; it never guesses values or starts work.
- Create static credentials with `connections add NAME --destination HTTPS_ORIGIN --field FIELD`, or `--value-env NAME` for one `value` field read from the local environment; approved suppliers can use `--secret-stdin` for one raw field or `--values-stdin` for JSON. Never put values in flags, chat, eval.json or uploaded inputs.
- Standard OAuth uses `--oauth-config NONSECRET_JSON`, then `connections authorize NAME` and `--poll`. HTTP MCP can discover its issuer and register a public client from its resource URL; explicit registered clients remain supported. Provider consent/login/MFA stays with the human. OAuth HTTP MCP refreshes the credential for each request; CLI/stdio/plugin tokens must cover the full trial. Never promise arbitrary login automation or replay tool calls.
- For HTTP MCP, bind the configured auth header to its environment field. The origin must match the connection; OAuth resource must equal the MCP URL. MCP initialization/tool discovery happens in the bounded trial before model calls.
- CLI/plugin checks are explicit `connection_check: { "command": "example", "args": ["account", "show"] }`. Confirm the command is safe and customer-authorized; Malm cannot infer that arbitrary commands are read-only.
- Resume preserves pins. Rotation needs explicit `eval setup --refresh-connections`; disconnect does not revoke provider access or stop running work. Keep origin/profile/org and config path in follow-up commands.
- Reconcile uncertain nonsecret receipts from the same directory before uploading again. Do not silently discard receipts, substitute versions or replay external side effects.
- See https://docs.malmhq.com/reference/connections.md for commands and limits.
