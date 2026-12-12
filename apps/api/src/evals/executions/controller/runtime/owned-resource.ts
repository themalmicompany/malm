import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectl } from '../control.ts';
import { saveControllerFact } from '../state.ts';
import { ownedComputeResourceSchema } from './compute.schema.ts';

type OwnedResourceIdentity = { name: string; namespace?: string; intent_id: string };

/** One journaled create: the directory, the kind, the owner identity and the object. */
export type OwnedResourceRequest = {
  journal: string;
  kind: string;
  identity: OwnedResourceIdentity;
  body: { metadata: object; [key: string]: unknown };
};

export const ownedResourceUid = (value: unknown, expected: OwnedResourceIdentity) => {
  const { metadata } = ownedComputeResourceSchema.parse(value);
  if (
    metadata.name !== expected.name ||
    metadata.namespace !== expected.namespace ||
    metadata.labels['malm.io/runtime-intent'] !== expected.intent_id ||
    metadata.deletionTimestamp
  ) {
    throw new Error('Compute resource differs from its original placement intent.');
  }
  return metadata.uid;
};

export const createOwnedResource = async (
  config: ExecutionControllerConfig,
  { journal, kind, identity, body }: OwnedResourceRequest,
  signal: AbortSignal,
) => {
  const request = join(journal, kind + '-requested.json');
  // Each operation can create once. A second caller cannot reuse its create fence.
  const createId = randomUUID();
  await saveControllerFact(request, {
    ...body,
    metadata: { ...body.metadata, annotations: { 'malm.io/runtime-create': createId } },
  });
  signal.throwIfAborted();
  const namespace = identity.namespace ? ['-n', identity.namespace] : [];
  let response;
  try {
    response = await controllerKubectl(config, [
      ...namespace,
      'create',
      '-f',
      request,
      '-o',
      'json',
    ]);
  } catch {
    response = await controllerKubectl(config, [
      ...namespace,
      'get',
      kind,
      identity.name,
      '-o',
      'json',
    ]);
  }
  const observed = ownedComputeResourceSchema.parse(parseJson(response.stdout));
  if (observed.metadata.annotations?.['malm.io/runtime-create'] !== createId) {
    throw new Error('Compute resource differs from its original create request.');
  }
  const uid = ownedResourceUid(observed, identity);
  await saveControllerFact(join(journal, kind + '-created.json'), { ...identity, uid });
  return uid;
};
