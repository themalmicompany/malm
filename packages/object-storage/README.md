# Object storage

`@malm/object-storage` is the S3-compatible storage client. The API, controller and publisher
processes create it with their own bucket and credentials and close it on shutdown.

- Shared references, errors and the storage contract live in
  [`@malm/contracts`](../contracts/). Clients can use them without the SDK or credentials.
- Writes are create-once with hash and length checks. An existing object is verified, never
  overwritten.
- JSON reads are bounded. Streams check bytes and hashes and honor timeouts and cancellation.
- The AWS SDK handles the S3 protocol. SDK retries are off; the caller decides what to do with an
  uncertain result.
- Authorization, publication approval and evidence selection belong to the calling feature. A
  signed download link does not make a bucket public.

The implementation is in [`src/objects.ts`](src/objects.ts) and
[`src/object-stream.ts`](src/object-stream.ts). Build it with
`pnpm --filter @malm/object-storage build`.
