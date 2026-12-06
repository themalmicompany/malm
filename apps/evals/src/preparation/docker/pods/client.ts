import { request } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import {
  PreparationPodError,
  preparationPodObservationSchema,
  preparationPodStatusDetailsSchema,
} from './pods.schema.ts';
import type { PreparationPodObservation } from './pods.schema.ts';

export const preparationServiceAccountDirectory = '/var/run/secrets/kubernetes.io/serviceaccount';

export type PreparationPodClient = {
  /** The one namespace this client can touch: its own projected ServiceAccount namespace. */
  readonly namespace: string;
  create(pod: JsonValue, signal?: AbortSignal): Promise<{ uid: string }>;
  read(name: string): Promise<PreparationPodObservation | null>;
  logs(
    name: string,
    maximum: number,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; truncated: boolean }>;
  delete(name: string, uid: string): Promise<void>;
};

const access = (detail: string) =>
  new PreparationPodError('PREPARATION_POD_ACCESS_MISSING', detail);

const interrupted = (detail: string) =>
  new PreparationPodError('PREPARATION_POD_UNCERTAIN', detail);

const answer = (
  input: {
    host: string;
    port: string;
    ca: Buffer;
    token: () => Promise<string>;
    signal?: AbortSignal;
    timeout: number;
  },
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: JsonValue | undefined,
  maximum = 1024 ** 2,
  truncate = false,
) =>
  new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    let settled = false,
      deadline: NodeJS.Timeout | undefined;
    const settle = (error: Error | null, result?: { status: number; body: Buffer }) => {
      if (settled) {
        return;
      }
      settled = true;
      if (deadline) {
        clearTimeout(deadline);
      }
      if (error) {
        reject(error);
      } else if (result) {
        resolve(result);
      }
    };
    const send = (token: string) => {
      if (settled) {
        return;
      }
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const connection = request(
        {
          host: input.host,
          port: input.port,
          ca: input.ca,
          path,
          method,
          agent: false,
          ...(input.signal ? { signal: input.signal } : {}),
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(payload
              ? { 'content-type': 'application/json', 'content-length': payload.length }
              : {}),
          },
        },
        (reply) => {
          const status = reply.statusCode ?? 0,
            chunks: Buffer[] = [];
          let bytes = 0;
          reply.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes <= maximum) {
              chunks.push(chunk);
            } else {
              reply.destroy();
              if (truncate) {
                settle(null, { status, body: Buffer.concat(chunks) });
                return;
              }
              settle(
                new PreparationPodError(
                  'PREPARATION_POD_INVALID',
                  'The Kubernetes API answer exceeds its allowance.',
                ),
              );
            }
          });
          reply.once('error', () => {
            settle(interrupted('The Kubernetes API answer was interrupted.'));
          });
          reply.once('end', () => {
            settle(null, { status, body: Buffer.concat(chunks) });
          });
        },
      );
      deadline = setTimeout(() => {
        settle(interrupted('The Kubernetes API did not answer within its deadline.'));
        connection.destroy();
      }, input.timeout);
      connection.once('error', () => {
        settle(interrupted('The Kubernetes API request failed before a verified answer.'));
      });
      connection.end(payload);
    };
    void input.token().then(send, (error: unknown) => {
      settle(
        error instanceof Error
          ? error
          : access('The projected ServiceAccount token is unreadable.'),
      );
    });
  });

const podPath = (namespace: string, name: string) =>
  `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}`;

const collectionPath = (namespace: string) =>
  `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`;

type StatusDetails = {
  message: string;
  reason: string;
  causes: { reason: string; message: string }[];
};
const emptyStatusDetails: StatusDetails = { message: '', reason: '', causes: [] };

const statusDetails = (body: Buffer): StatusDetails => {
  try {
    const parsed = preparationPodStatusDetailsSchema.parse(parseJson(body.toString('utf8')));
    return {
      message: parsed.message ?? '',
      reason: parsed.reason ?? '',
      causes: (parsed.details?.causes ?? []).map((cause) => ({
        reason: cause.reason ?? '',
        message: cause.message ?? '',
      })),
    };
  } catch {
    return emptyStatusDetails;
  }
};

/** An admission denial carries the policy's own words, not a plain RBAC refusal. */
const admissionDenied = (status: StatusDetails) =>
  [status.message, ...status.causes.map((cause) => cause.message)].some((text) =>
    /admission|denied the request|webhook|PodSecurity/iu.test(text),
  ) ||
  status.causes.some((cause) => cause.reason === 'FieldValueForbidden') ||
  (status.reason === 'Forbidden' && status.causes.length > 0);

/**
 * Map a refusal to the operator's cause. A missing or refused token is access,
 * but an admission denial is the policy's decision and must not be reported as
 * a ServiceAccount grant problem.
 */
export const preparationPodRefusal = (status: number, body: Buffer = Buffer.alloc(0)) => {
  const details = statusDetails(body),
    message = details.message,
    suffix = message ? `: ${message}` : '';
  if (status === 401) {
    return access('The preparation ServiceAccount token was refused.');
  }
  if (status === 403) {
    return admissionDenied(details)
      ? new PreparationPodError(
          'PREPARATION_POD_FAILED',
          `The admission policy denied the preparation pod${suffix}.`,
        )
      : access('The preparation ServiceAccount is not granted this pod operation.');
  }
  if (status === 409) {
    return new PreparationPodError(
      'PREPARATION_POD_HELD',
      'The Kubernetes API refused the pod operation because its identity changed.',
    );
  }
  if (status === 400 || status === 422) {
    return new PreparationPodError(
      'PREPARATION_POD_INVALID',
      `The Kubernetes API refused the pod operation with status ${String(status)}${suffix}.`,
    );
  }
  return interrupted(`The Kubernetes API returned status ${String(status)}${suffix}.`);
};

/**
 * The pod client reads its own projected namespace, token and cluster CA: it never
 * accepts a kubeconfig and cannot address any namespace but the one bound to it.
 */
export const inClusterPreparationPodClient = async (
  environment: NodeJS.ProcessEnv = process.env,
): Promise<PreparationPodClient> => {
  const host = environment['KUBERNETES_SERVICE_HOST'],
    port = environment['KUBERNETES_SERVICE_PORT'];
  if (!host || !port) {
    throw access(
      'Preparation pod mode requires the projected Kubernetes service endpoints in its own environment.',
    );
  }
  const [namespace, ca] = await Promise.all([
    readFile(join(preparationServiceAccountDirectory, 'namespace'), 'utf8').then(
      (value) => value.trim(),
      () => {
        throw access('Preparation pod mode requires its projected ServiceAccount namespace.');
      },
    ),
    readFile(join(preparationServiceAccountDirectory, 'ca.crt')).catch(() => {
      throw access('Preparation pod mode requires its projected ServiceAccount certificate.');
    }),
  ]);
  if (!/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u.test(namespace) || namespace.length > 253) {
    throw access('Preparation pod mode received an invalid ServiceAccount namespace.');
  }
  const token = () =>
    readFile(join(preparationServiceAccountDirectory, 'token'), 'utf8').then(
      (value) => value.trim(),
      () => {
        throw access('Preparation pod mode requires its projected ServiceAccount token.');
      },
    );
  const address = { host, port, ca, token, timeout: 30000 };
  return {
    namespace,
    create: async (pod, signal) => {
      const reply = await answer(
        { ...address, ...(signal ? { signal } : {}) },
        'POST',
        collectionPath(namespace),
        pod,
      );
      if (reply.status !== 201) {
        throw preparationPodRefusal(reply.status, reply.body);
      }
      return {
        uid: preparationPodObservationSchema.parse(parseJson(reply.body.toString())).metadata.uid,
      };
    },
    read: async (name) => {
      const reply = await answer(address, 'GET', podPath(namespace, name), undefined);
      if (reply.status === 404) {
        return null;
      }
      if (reply.status !== 200) {
        throw preparationPodRefusal(reply.status, reply.body);
      }
      const pod = preparationPodObservationSchema.parse(parseJson(reply.body.toString()));
      if (pod.metadata.namespace !== namespace || pod.metadata.name !== name) {
        throw new PreparationPodError(
          'PREPARATION_POD_HELD',
          'A pod answer addressed another pod than the one requested.',
        );
      }
      return pod;
    },
    logs: async (name, maximum, signal) => {
      const reply = await answer(
        { ...address, ...(signal ? { signal } : {}) },
        'GET',
        `${podPath(namespace, name)}/log?container=run&follow=false`,
        undefined,
        maximum + 1,
        true,
      );
      if (reply.status !== 200) {
        throw preparationPodRefusal(reply.status, reply.body);
      }
      return {
        bytes: reply.body.subarray(0, maximum),
        truncated: reply.body.length > maximum,
      };
    },
    delete: async (name, uid) => {
      const reply = await answer(address, 'DELETE', podPath(namespace, name), {
        apiVersion: 'v1',
        kind: 'DeleteOptions',
        gracePeriodSeconds: 0,
        propagationPolicy: 'Background',
        preconditions: { uid },
      });
      if (reply.status !== 200 && reply.status !== 202 && reply.status !== 404) {
        throw preparationPodRefusal(reply.status, reply.body);
      }
    },
  };
};
