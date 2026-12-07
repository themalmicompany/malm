import { openDatabase } from './database/client.ts';
import { apiConfigSchema } from './config.schema.ts';
import { errorCode } from '@malm/os-compat';
import { createBuiltInAuth } from './auth/built-in/index.ts';
import { reportBrowserAccess } from './auth/built-in/browser-session.ts';
import { createRuntimeTelemetry } from './observability/telemetry.ts';
import { buildServers } from './server.ts';
import { createObjectStore } from '@malm/object-storage';
import { loadConnectionCipher } from './connections/encryption.ts';
const config = apiConfigSchema.parse(process.env);
const pool = openDatabase(config.DATABASE_URL);
const builtInAuth = await createBuiltInAuth({
  databaseUrl: config.AUTH_DATABASE_URL,
  secret: config.BETTER_AUTH_SECRET,
  baseUrl: config.BETTER_AUTH_URL,
});
const browserReport = reportBrowserAccess({
  baseUrl: config.BETTER_AUTH_URL,
  session: builtInAuth.browserSession(),
  hasOrganization: builtInAuth.hasOrganization,
});
const builtInSignInOrigins = [new URL(config.BETTER_AUTH_URL).origin];
const telemetry = createRuntimeTelemetry('malm-api');
const store = createObjectStore(
  {
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    accessKeyId: config.S3_ACCESS_KEY_ID,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY,
  },
  telemetry.operations,
);
const connections = await loadConnectionCipher(config.CONNECTION_KEYS_FILE);
const servers = await buildServers({
  ...(connections ? { connections } : {}),
  ...(config.CONNECTION_OAUTH_REDIRECT_URI
    ? { connectionRedirectUri: config.CONNECTION_OAUTH_REDIRECT_URI }
    : {}),
  telemetry,
  pool,
  builtInAuth: {
    handler: builtInAuth.handler,
    signInOrigins: builtInSignInOrigins,
  },
  verifyBuiltInApiKey: builtInAuth.verifyApiKey,
  builtInApiKeys: {
    create: builtInAuth.createOrganizationApiKey,
    list: builtInAuth.listOrganizationApiKeys,
    revoke: builtInAuth.revokeOrganizationApiKey,
  },
  builtInCli: {
    verify: builtInAuth.verifyCliAccessToken,
    userIdentity: builtInAuth.cliIdentity,
    requireAdmin: builtInAuth.requireCliAdmin,
  },
  ...(config.MIN_CLI_VERSION ? { minimumCliVersion: config.MIN_CLI_VERSION } : {}),
  localPlanSecrets: config.LOCAL_PLAN_SECRETS === '1',
  ...(config.REVIEW_MODELS === undefined
    ? {}
    : { reviewModels: config.REVIEW_MODELS.split(',').filter(Boolean) }),
  ...(config.EXECUTION_MODELS === undefined
    ? {}
    : { executionModels: config.EXECUTION_MODELS.split(',').filter(Boolean) }),
  logger: true,
  storage: { store, bucket: config.S3_BUCKET },
  publication: { bucket: config.S3_PUBLICATION_BUCKET },
  browserReport,
});
const close = async () => {
  await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
  await builtInAuth.close();
  await telemetry.shutdown();
  store.close();
  await pool.$client.end();
};
process.once('SIGINT', () => {
  void close();
});
process.once('SIGTERM', () => {
  void close();
});
try {
  await servers.publicApi.listen({ host: config.API_HOST, port: config.API_PORT });
  await servers.privateApi.listen({ host: config.API_PRIVATE_HOST, port: config.API_PRIVATE_PORT });
} catch (error) {
  await close();
  const code = errorCode(error);
  throw new Error(
    `API startup failed${code ? ` (${code})` : ''}. Check private database and listener configuration.`,
    { cause: error },
  );
}
