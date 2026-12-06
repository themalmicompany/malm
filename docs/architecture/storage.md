# Storage

Files live in S3-compatible object storage. The local install and the Helm chart
default to SeaweedFS; any S3 API works. `packages/object-storage` wraps the AWS
SDK v3 client.

## Client rules

- Writes happen once and are checked by SHA-256 and length. An existing object
  is verified, never overwritten.
- Uploads land under a `staging` key; `seal` copies them server-side to the
  final key and confirms the size.
- JSON reads are capped (256 KiB by default). Streams check bytes and hashes and
  can time out or be cancelled. Staged artifacts are capped at 4 GiB.
- SDK retries are off. The caller decides what to do after an uncertain result.

## Buckets and keys

Two buckets, which must differ (the API and the chart both refuse the same name):

- **Private** (`S3_BUCKET`, default `malm-local-evidence`). Everything sits
  under `orgs/{org}/evaluations/{evaluation}/`:
  - `inputs/{upload}/…`: uploaded inputs, sealed after upload completes.
  - `executions/{execution}/objects/{sha256}`: content-addressed trial evidence.
  - `executions/{execution}/controller-results/…`: rendered reports.
  - `executions/{execution}/controller-saved/…`: saved-action checkpoints.
  - `executions/{execution}/manifests/{hash}`: analysis manifests.
- **Publication** (`S3_PUBLICATION_BUCKET`, default `malm-publications`):
  `publications/{report|definition}/{slug}/{revision}/files/{name}`.

Other settings: `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`. Only the API, controller and report publisher hold them.

## Uploads and downloads

Input uploads accept only `application/octet-stream`, get a reserved
three-minute transfer window, and abort if the client disconnects
(`apps/api/src/evals/transfer.ts`). Downloads (`apps/api/src/evals/attachments.ts`) are
always sent as attachments with `nosniff`, a sandboxing CSP, `no-store` and an
`X-Content-SHA256` header.

## Publication

An organization admin publishes a report with
`POST /v1/orgs/:orgId/publications`, sending the exact files and their hash.
Before promotion, the content is checked against every live connection value
and its redaction hashes. The report publisher
(`apps/api/src/evals/publication/runtime`) copies approved files into the
publication bucket and handles withdrawals. Readers use
`/v1/public/publications/:slug`, which re-checks the approved revision on each
request.

## Controller and trial disk

The controller keeps per-attempt state files in `CONTROLLER_STATE_DIRECTORY`.
Each trial gets its own volume from the `malm-trial-disk` StorageClass with a
`Retain` policy; losing a pod never deletes its disk. Staging objects are
removed only after a capture is acknowledged in Postgres.

## Runtime artifact

`apps/evals/build.ts` builds a sealed runtime artifact with a manifest and its
SHA-256. The controller pins it with `CONTROLLER_RUNTIME_SHA256`, and attempts
keep the runtime they started with, so an upgrade never changes the code behind
existing evidence (`controller/release.ts`).
