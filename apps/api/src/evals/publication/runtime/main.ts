import { createRuntimeTelemetry } from '../../../observability/telemetry.ts';
import { openDatabase } from '../../../database/client.ts';
import { createObjectStore } from '@malm/object-storage';
import { createPublicationReconciler } from '../reconcile.ts';
import { publicationSecretResolver, requirePublicationVault } from './secrets.ts';
import { publisherConfigSchema } from './runtime.schema.ts';

import { loadConnectionCipher } from '../../../connections/encryption.ts';
const config = publisherConfigSchema.parse(process.env);
const connections = await loadConnectionCipher(config.CONNECTION_KEYS_FILE);
const shutdown = new AbortController();
const operator = openDatabase(config.DISPATCH_DATABASE_URL);
const apiPool = openDatabase(config.DATABASE_URL);
const telemetry = createRuntimeTelemetry('malm-report-publisher');
const store = createObjectStore(
  {
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  },
  telemetry.operations,
);
const reconcile = createPublicationReconciler({
  operator,
  apiPool,
  store,
  privateBucket: config.S3_BUCKET,
  publicationBucket: config.S3_PUBLICATION_BUCKET,
  options: {
    resolveSecrets: publicationSecretResolver({
      tenant: apiPool,
      store,
      bucket: config.S3_BUCKET,
      ...(connections ? { connections } : {}),
    }),
    purge: () => Promise.resolve(),
  },
  telemetry,
});
let active: Promise<void> | undefined;
const tick = () => {
  if (active) {
    return;
  }
  active = reconcile()
    .then((result) => {
      if (result.completed || result.pending) {
        console.log(JSON.stringify({ event: 'publication_reconciled', ...result }));
      }
    })
    .catch(() => {
      console.error(JSON.stringify({ event: 'publication_reconciliation_failed' }));
    })
    .finally(() => {
      active = undefined;
    });
};
let timer: ReturnType<typeof setInterval> | undefined;
let closing: Promise<void> | undefined;
const close = () =>
  (closing ??= (async () => {
    clearInterval(timer);
    shutdown.abort();
    await active;
    store.close();
    await telemetry.shutdown();
    await Promise.all([operator.$client.end(), apiPool.$client.end()]);
  })());
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void close();
  });
}

try {
  await requirePublicationVault(operator, Boolean(connections));
  if (closing) {
    await closing;
  } else if (process.argv.slice(2).length === 1 && process.argv[2] === '--preflight') {
    await close();
  } else if (process.argv.length === 2) {
    tick();
    timer = setInterval(tick, 30000);
  } else {
    throw new Error('Publisher accepts only --preflight or no arguments.');
  }
} catch (error) {
  await close();
  throw error;
}
