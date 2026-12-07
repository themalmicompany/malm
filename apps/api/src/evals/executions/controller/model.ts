import { createHmac, randomBytes, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import type { Database } from '../../../database/connection.ts';
import { canonicalJson, sha256, toJsonValue } from '@malm/contracts';
import {
  modelRouteForAgent,
  kubernetesEnvironmentSchema,
  modelGatewayComponent,
} from '@malm/eval-contracts';
import type { ControllerScope, EvalAgent } from '@malm/eval-contracts';
import { controllerModelScopeSchema } from '../../model-gateway/gateway.schema.ts';
import { bindControllerModelGrant } from './model-grant.ts';
import { rehearsalModelFixture } from './config.schema.ts';
import type { ExecutionControllerConfig } from './config.schema.ts';
import { ControllerAccessError, isUnder } from './control.ts';
import { optionalControllerFact, saveControllerFact } from './state.ts';
import { controllerTargetRedactionValues } from './credentials.ts';
import {
  controllerTargetCredentialsSchema,
  controllerModelNonceFactSchema,
} from './credentials.schema.ts';

type Owner = Pick<
  z.infer<typeof controllerModelScopeSchema>,
  | 'org_id'
  | 'execution_id'
  | 'request_id'
  | 'controller_id'
  | 'controller_epoch'
  | 'trial_id'
  | 'attempt'
  | 'purpose'
  | 'credential_policy'
>;

export const groupedRehearsalNonce = (seed: string, scope: ControllerScope) =>
  createHmac('sha256', seed)
    .update(canonicalJson(toJsonValue(scope)).bytes)
    .digest('base64url');

export const readControllerCaptureSecrets = async (
  config: ExecutionControllerConfig,
  directory: string,
  groupedRehearsalScope?: ControllerScope,
) => {
  const fact = await optionalControllerFact(
    join(directory, 'model-nonce.json'),
    controllerModelNonceFactSchema,
  );
  const targets = await optionalControllerFact(
    join(directory, 'target-credentials.json'),
    controllerTargetCredentialsSchema,
  );
  const fixtureKey = config.CONTROLLER_REHEARSAL_MODEL_KEY;
  const rehearsalKey =
    fixtureKey && groupedRehearsalScope
      ? groupedRehearsalNonce(fixtureKey, groupedRehearsalScope)
      : fixtureKey;
  const grant = fact?.nonce;
  const durable = targets ? controllerTargetRedactionValues(targets) : [];
  if (!grant && rehearsalKey) {
    durable.unshift(rehearsalKey);
  }
  if (!grant && !durable.length) {
    throw new Error('Original model redaction material is unavailable; retain private evidence.');
  }
  return { grant, durable };
};

/** A projected Secret mounts as a link, so resolve it only inside its own mount. */
export const readControllerModelCa = async (configured: string) => {
  const path = await realpath(configured).catch(() => {
    throw new ControllerAccessError(
      'CONTROLLER_MODEL_CA_UNAVAILABLE',
      `CONTROLLER_MODEL_CA_FILE is missing at ${configured}; mount the model CA.`,
    );
  });
  if (path !== configured && !isUnder(path, dirname(configured))) {
    throw new ControllerAccessError(
      'CONTROLLER_MODEL_CA_REDIRECTED',
      `CONTROLLER_MODEL_CA_FILE at ${configured} must resolve inside its own mount, not ${path}.`,
    );
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== 0 || info.mode & 0o022 || info.size > 16384) {
      throw new Error('Model trust certificate is unowned or writable.');
    }
    const certificate = await file.readFile('utf8');
    new X509Certificate(certificate);
    return certificate;
  } finally {
    await file.close();
  }
};

/** The plan applies per agent: only Claude Code attempts get a plan scope; others use their provider route. */
export const controllerModelScope = (owner: Owner, agent: EvalAgent, planAuth: boolean) =>
  controllerModelScopeSchema.parse({
    runtime: 'kubernetes_v1',
    ...owner,
    ...modelRouteForAgent(agent),
    ...(planAuth && agent.kind === 'claude' ? { plan_auth: true as const } : {}),
  });

/** Only the public trust certificate reaches pods; the controller retains gateway and SQL authority. */
export const controllerModelCredential = async (
  config: ExecutionControllerConfig,
  pool: Database,
  owner: Owner,
  agent: EvalAgent,
  directory: string,
  existingOnly = false,
  planAuth = false,
) => {
  if (rehearsalModelFixture(config)) {
    if (!config.CONTROLLER_REHEARSAL_MODEL_URL || !config.CONTROLLER_REHEARSAL_MODEL_KEY) {
      throw new Error('Rehearsal model configuration is unavailable.');
    }
    return {
      base_url: config.CONTROLLER_REHEARSAL_MODEL_URL.replace(/\/$/u, ''),
      nonce: config.CONTROLLER_REHEARSAL_MODEL_KEY,
      network: {},
    };
  }
  const scope = controllerModelScope(owner, agent, planAuth);
  if (existingOnly) {
    const fact = await optionalControllerFact(
      join(directory, 'model-nonce.json'),
      controllerModelNonceFactSchema,
    );
    if (
      !fact ||
      canonicalJson(toJsonValue(fact.scope)).hash !== canonicalJson(toJsonValue(scope)).hash
    ) {
      throw new Error('Original reviewer model binding is unavailable; retain its evidence.');
    }
    await bindControllerModelGrant(pool, scope, sha256(Buffer.from(fact.nonce)), false);
    return { base_url: fact.base_url, nonce: fact.nonce, network: {} };
  }
  if (!config.CONTROLLER_MODEL_BASE_URL || !config.CONTROLLER_MODEL_CA_FILE) {
    throw new Error('The private model gateway is not configured.');
  }
  const certificate = await readControllerModelCa(config.CONTROLLER_MODEL_CA_FILE);
  const url = new URL(config.CONTROLLER_MODEL_BASE_URL);
  const network = {
    model_gateway: kubernetesEnvironmentSchema.shape.model_gateway.unwrap().parse({
      address: url.hostname,
      port: Number(url.port),
      ...(config.CONTROLLER_MODEL_GATEWAY_NAMESPACE
        ? { namespace: config.CONTROLLER_MODEL_GATEWAY_NAMESPACE, component: modelGatewayComponent }
        : {}),
    }),
    model_ca: kubernetesEnvironmentSchema.shape.model_ca.unwrap().parse(certificate),
  };
  const expected = { scope, base_url: url.origin, ca_sha256: sha256(Buffer.from(certificate)) };
  const path = join(directory, 'model-nonce.json');
  let fact = await optionalControllerFact(path, controllerModelNonceFactSchema);
  const create = !fact;
  if (!fact) {
    fact = { ...expected, nonce: randomBytes(32).toString('base64url') };
    await saveControllerFact(path, fact);
  }
  if (
    canonicalJson(
      toJsonValue({ scope: fact.scope, base_url: fact.base_url, ca_sha256: fact.ca_sha256 }),
    ).hash !== canonicalJson(toJsonValue(expected)).hash
  ) {
    throw new Error('The original model binding changed; retain its grant without replacement.');
  }
  await bindControllerModelGrant(pool, scope, sha256(Buffer.from(fact.nonce)), create);
  return { base_url: fact.base_url, nonce: fact.nonce, network };
};
