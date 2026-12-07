import { createInterface } from 'node:readline';
import type { Duplex } from 'node:stream';
import { parseJson, type JsonValue } from '@malm/contracts';

import { evalErrors, EvaluationError } from '../../errors.ts';
import { hostEnvelopeSchema, hostBodySchema, hostReplySchema } from './host-envelope.schema.ts';

const genericRefusal =
  'Malm could not complete this lifecycle request. Inspect saved run evidence.';

// Codes whose messages are vetted to name settings only, never values.
const explainedAdmissionCodes = new Set(['EVAL_ENVIRONMENT_VALUE_MISSING']);

/**
 * The trial reports this text in its exception. Only allowlisted Malm-authored
 * details are returned; anything else keeps the generic guidance.
 */
const admissionRefusal = (error: unknown): string => {
  const refusal = evalErrors.modelAdmissionRefused(
    error instanceof EvaluationError && explainedAdmissionCodes.has(error.detail.code)
      ? error.detail.message
      : genericRefusal,
  );
  return `${refusal.code}: ${refusal.message}`;
};

/** Correlation permits blocked admissions and independent release/capture replies on one pipe. */
export const readHostRequests = async (
  channel: Duplex,
  recordEvent: (value: JsonValue) => Promise<string>,
  handle: (value: JsonValue, requestId: string) => Promise<JsonValue>,
  onFailure: (error: Error) => void,
  onTrialStart?: (value: JsonValue) => Promise<JsonValue>,
) => {
  const lines = createInterface({ input: channel, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  let failure: Error | undefined;
  const received = new Set<string>();
  const reply = (value: object) =>
    new Promise<void>((resolve, reject) => {
      channel.write(JSON.stringify(value) + '\n', (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  const dispatch = async (line: string) => {
    const envelope = hostEnvelopeSchema.parse(parseJson(line));
    const { request_id: requestId, ...body } = envelope;
    if (received.has(requestId)) {
      throw new Error('Duplicate runtime request identity.');
    }
    received.add(requestId);
    const message = hostBodySchema.parse(body);
    try {
      const result = envelope.event.startsWith('trial_')
        ? {
            trial_id: await recordEvent(message),
            ...(envelope.event === 'trial_started' && onTrialStart
              ? { placement: await onTrialStart(message) }
              : {}),
          }
        : await handle(message, requestId);
      await reply({ request_id: requestId, ...hostReplySchema.parse(result) });
    } catch (error) {
      await reply({
        request_id: requestId,
        error: envelope.event === 'model_admit' ? admissionRefusal(error) : genericRefusal,
      });
      if (envelope.event !== 'model_admit') {
        throw error;
      }
    }
  };
  try {
    for await (const line of lines) {
      const request = dispatch(line).catch((error) => {
        failure ??= error instanceof Error ? error : new Error('Invalid runtime request.');
        onFailure(new Error('The runtime lifecycle channel failed.', { cause: error }));
        channel.destroy();
      });
      pending.add(request);
      void request.then(() => pending.delete(request));
    }
  } catch (error) {
    failure ??=
      error instanceof Error ? error : new Error('The runtime channel closed unexpectedly.');
    onFailure(failure);
  } finally {
    if (pending.size) {
      onFailure(new Error('The runtime closed with unanswered lifecycle requests.'));
    }
    await Promise.all(pending);
    lines.close();
  }
  if (failure) {
    throw failure;
  }
};
