import { readFile } from 'node:fs/promises';
import { openDatabase } from '../../database/client.ts';
import { createRuntimeTelemetry, startMetricsServer } from '../../observability/telemetry.ts';
import { startModelRuntime } from './runtime/start.ts';
import { modelGatewayServiceConfigSchema } from './runtime/service.schema.ts';
import { buildModelGatewayServer } from './server.ts';
import { errorCode } from '@malm/os-compat';

const start = async () => {
  const config = modelGatewayServiceConfigSchema.parse(process.env);
  const telemetry = createRuntimeTelemetry('malm-model-gateway');
  const pool = openDatabase(config.DISPATCH_DATABASE_URL);
  const modelPool = config.MODEL_DATABASE_URL ? openDatabase(config.MODEL_DATABASE_URL) : undefined;
  let model: Awaited<ReturnType<typeof startModelRuntime>> = null;
  let server: Awaited<ReturnType<typeof buildModelGatewayServer>> | undefined;
  let metrics: Awaited<ReturnType<typeof startMetricsServer>> | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      let failed = false;
      for (const cleanup of [
        () => server?.close(),
        () => metrics?.close(),
        () => model?.close(),
        () => telemetry.shutdown(),
        async () => {
          await pool.$client.end();
          await modelPool?.$client.end();
        },
      ]) {
        try {
          await cleanup();
        } catch {
          failed = true;
        }
      }
      if (failed) {
        throw new Error('Private model gateway shutdown failed.');
      }
    })();
    return closing;
  };
  try {
    model = await startModelRuntime(
      pool,
      config.REDIS_URL,
      config.MODEL_GATEWAY_CONFIG_FILE,
      telemetry.operations,
      modelPool,
      config.MODEL_PRICE_SYNC,
    );
    if (!model) {
      throw new Error('Private model gateway configuration is missing.');
    }
    const running = model;
    server = await buildModelGatewayServer({
      gateway: running.gateway,
      pool,
      ...(modelPool ? { modelPool } : {}),
      tls: {
        key: await readFile(config.PRIVATE_TLS_KEY_FILE),
        cert: await readFile(config.PRIVATE_TLS_CERT_FILE),
      },
      logger: true,
      telemetry,
      localPlanSecrets: config.LOCAL_PLAN_SECRETS === '1',
    });
    await server.listen({ host: config.CONTROL_HOST, port: config.CONTROL_PORT });
    metrics = await startMetricsServer(
      async () => telemetry.metrics() + (await running.redisUp()),
      3114,
      '0.0.0.0',
    );
    const shutdown = () => {
      void close().catch(() => {
        console.error(JSON.stringify({ event: 'model_gateway_shutdown_failed' }));
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    await close();
    throw new Error('Private model gateway startup failed.', { cause: error });
  }
};
try {
  await start();
} catch (error) {
  const code = errorCode(error instanceof Error ? error.cause : undefined);
  console.error(
    JSON.stringify({ event: 'model_gateway_startup_failed', ...(code ? { code } : {}) }),
  );
  process.exitCode = 1;
}
