import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { parseJson } from '@malm/contracts';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_HOST,
  linearObservationInvocationSchema,
  linearObservationReplySchema,
  type LinearObservationErrorCode,
  type LinearObservationInvocation,
  type LinearObservationReply,
} from '@malm/eval-contracts';
import { isCredentialFreeChild } from '../../execution/kubernetes/child-profile.ts';
import {
  LinearObservationError,
  MTEST_SNAPSHOT_DOCUMENT,
  assertPinnedDocument,
  mapMtestSnapshot,
  mtestSnapshotDocumentSha256,
} from './snapshot.ts';

const maxResponseBytes = 256 * 1024;
const maxRequestBodyBytes = 16 * 1024;
const maxInvocationBytes = 64 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export type LinearSnapshotResponse = {
  statusCode?: number | undefined;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end' | 'error', listener: () => void): unknown;
  resume(): void;
  destroy(): void;
};

export type LinearSnapshotClient = {
  on(event: 'error', listener: (error: Error) => void): unknown;
  end(body: string): void;
};

export type LinearSnapshotRequest = (
  options: RequestOptions,
  callback: (response: LinearSnapshotResponse) => void,
) => LinearSnapshotClient;

const httpsSnapshotRequest: LinearSnapshotRequest = (options, callback) =>
  httpsRequest(options, (response) => {
    callback(response);
  });

/**
 * One HTTPS POST to the fixed host and path, pinned to the controller-resolved
 * address. There is no redirect or retry path.
 */
export const postMtestSnapshot = (
  input: { address: string; token: string; issue_id: string; timeout_ms?: number },
  send: LinearSnapshotRequest = httpsSnapshotRequest,
): Promise<unknown> => {
  if (isIP(input.address) !== 4) {
    return Promise.reject(
      new LinearObservationError('LINEAR_OBSERVATION_INVOCATION', 'The pinned address is invalid.'),
    );
  }
  if (!uuid.test(input.issue_id)) {
    return Promise.reject(
      new LinearObservationError('LINEAR_OBSERVATION_INVOCATION', 'The issue id is invalid.'),
    );
  }
  if (input.token.length === 0 || /\s/u.test(input.token)) {
    return Promise.reject(
      new LinearObservationError(
        'LINEAR_OBSERVATION_INVOCATION',
        'The read credential is invalid.',
      ),
    );
  }
  const body = JSON.stringify({
    query: MTEST_SNAPSHOT_DOCUMENT,
    variables: { id: input.issue_id },
  });
  if (Buffer.byteLength(body) > maxRequestBodyBytes) {
    return Promise.reject(
      new LinearObservationError('LINEAR_OBSERVATION_LIMIT', 'The GraphQL request is too large.'),
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: LinearObservationError) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const request = send(
      {
        protocol: 'https:',
        host: input.address,
        port: 443,
        path: '/graphql',
        method: 'POST',
        servername: MTEST_LINEAR_HOST,
        headers: {
          host: MTEST_LINEAR_HOST,
          authorization: input.token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        lookup: (_hostname, _options, callback) => {
          callback(null, input.address, 4);
        },
        signal: AbortSignal.timeout(input.timeout_ms ?? 10_000),
      },
      (response) => {
        const status = response.statusCode;
        if (status === 401 || status === 403) {
          response.resume();
          fail(
            new LinearObservationError(
              'LINEAR_OBSERVATION_AUTH',
              'Linear refused the read credential.',
            ),
          );
          return;
        }
        if (status !== 200) {
          response.resume();
          fail(
            new LinearObservationError(
              'LINEAR_OBSERVATION_HTTP',
              'Linear did not return a successful response.',
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > maxResponseBytes) {
            response.destroy();
            fail(
              new LinearObservationError(
                'LINEAR_OBSERVATION_LIMIT',
                'The Linear response exceeds its allowance.',
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', () => {
          fail(
            new LinearObservationError(
              'LINEAR_OBSERVATION_TRANSPORT',
              'The Linear response could not be read.',
            ),
          );
        });
        response.on('end', () => {
          if (settled) {
            return;
          }
          try {
            const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            settled = true;
            resolve(payload);
          } catch {
            fail(
              new LinearObservationError(
                'LINEAR_OBSERVATION_GRAPHQL',
                'Linear returned a malformed response.',
              ),
            );
          }
        });
      },
    );
    request.on('error', () => {
      fail(
        new LinearObservationError(
          'LINEAR_OBSERVATION_TRANSPORT',
          'The Linear request could not be completed.',
        ),
      );
    });
    request.end(body);
  });
};

/** Validate one invocation, make exactly one request and return the bounded reply. */
export const inspectLinearIssue = async (
  invocation: unknown,
  send?: LinearSnapshotRequest,
): Promise<LinearObservationReply> => {
  const parsed = linearObservationInvocationSchema.safeParse(invocation);
  if (!parsed.success) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_INVOCATION',
      'The observation invocation is invalid.',
    );
  }
  assertPinnedDocument();
  const payload = await postMtestSnapshot(
    {
      address: parsed.data.address,
      token: parsed.data.read_token,
      issue_id: parsed.data.issue_id,
    },
    send,
  );
  const observedAt = new Date().toISOString();
  const issue = mapMtestSnapshot(payload, parsed.data.issue_id);
  return linearObservationReplySchema.parse({
    protocol: 'linear_mtest_snapshot_v1',
    query_version: parsed.data.query_version,
    document_sha256: mtestSnapshotDocumentSha256(),
    observed_at: observedAt,
    issue,
  });
};

const readInvocation = async (stream: AsyncIterable<string | Buffer>) => {
  const decoder = new StringDecoder('utf8');
  let text = '';
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (Buffer.byteLength(text) > maxInvocationBytes) {
      throw new LinearObservationError(
        'LINEAR_OBSERVATION_LIMIT',
        'The observation invocation exceeds its allowance.',
      );
    }
  }
  text += decoder.end();
  return text;
};

/**
 * Entry runner for the sealed child. It checks the fixed unprivileged profile,
 * bounds stdin and refuses an invalid invocation before any request.
 */
export const runLinearInspector = async (input: {
  uid: number | undefined;
  environment: readonly string[];
  stream: AsyncIterable<string | Buffer>;
  inspect?: (invocation: LinearObservationInvocation) => Promise<LinearObservationReply>;
}) => {
  if (!isCredentialFreeChild(input.uid, input.environment)) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_PROFILE',
      'The Linear inspector requires its unprivileged credential-free profile.',
    );
  }
  const text = await readInvocation(input.stream);
  let raw: unknown;
  try {
    raw = parseJson(text);
  } catch {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_INVOCATION',
      'The observation invocation is not JSON.',
    );
  }
  const parsed = linearObservationInvocationSchema.safeParse(raw);
  if (!parsed.success) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_INVOCATION',
      'The observation invocation is invalid.',
    );
  }
  const inspect = input.inspect ?? ((value) => inspectLinearIssue(value));
  const reply = await inspect(parsed.data);
  if (reply.document_sha256 !== MTEST_LINEAR_DOCUMENT_SHA256) {
    throw new LinearObservationError(
      'LINEAR_OBSERVATION_INVOCATION',
      'The reply does not match the pinned document.',
    );
  }
  return { stdout: JSON.stringify(linearObservationReplySchema.parse(reply)) + '\n' };
};

export const linearObservationErrorCode = (error: unknown): LinearObservationErrorCode =>
  error instanceof LinearObservationError ? error.code : 'LINEAR_OBSERVATION_TRANSPORT';
