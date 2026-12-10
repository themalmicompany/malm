import type { z } from 'zod';
import { usageObjectSchema, usageReportSchema } from './usage.schema.ts';
import type { modelOperationSchema } from '@malm/eval-contracts';
import { tokenUsageSchema } from '@malm/eval-contracts';

const hostedOutputItems = new Set([
  'web_search_call',
  'file_search_call',
  'code_interpreter_call',
  'image_generation_call',
  'mcp_call',
]);

/** Observe usage and Responses completion without changing or retaining response bytes. */
export const observeUsage = (
  operation: z.infer<typeof modelOperationSchema>,
  streaming: boolean,
) => {
  const decoder = new TextDecoder();
  let buffer = '';
  let invalid = false;
  let ended = !streaming;
  let responseCompleted = false;
  let measured: z.infer<typeof usageReportSchema> = {};
  let hostedCalls = 0;
  let model: string | null = null;
  let tier: string | null = null;
  const consume = (value: unknown) => {
    const event = usageObjectSchema.safeParse(value);
    if (!event.success) {
      invalid = true;
      return;
    }
    let data = event.data;
    if (
      typeof data['type'] === 'string' &&
      ['error', 'response.failed', 'response.incomplete'].includes(data['type'])
    ) {
      invalid = true;
    }
    if (data['type'] === 'message_stop' || data['type'] === 'response.completed') {
      ended = true;
    }
    const nested = usageObjectSchema.safeParse(data['message'] ?? data['response']);
    if (
      operation === 'responses' &&
      streaming &&
      data['type'] === 'response.completed' &&
      nested.success &&
      nested.data['status'] === 'completed'
    ) {
      responseCompleted = true;
    }
    if (nested.success) {
      data = nested.data;
    }
    if (typeof data['model'] === 'string' && data['model'].length <= 200) {
      model = data['model'];
    }
    // OpenAI reports a hosted tool call as an output item of the final response.
    if (Array.isArray(data['output'])) {
      hostedCalls = data['output'].filter((item: unknown) =>
        hostedOutputItems.has(String(usageObjectSchema.safeParse(item).data?.['type'])),
      ).length;
    }
    if (typeof data['service_tier'] === 'string') {
      tier = data['service_tier'];
    }
    if (data['usage'] !== undefined && data['usage'] !== null) {
      const usage = usageReportSchema.safeParse(data['usage']);
      if (!usage.success) {
        invalid = true;
      } else {
        measured = { ...measured, ...usage.data };
      }
    }
  };
  const event = (block: string) => {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data) {
      return;
    }
    if (data === '[DONE]') {
      ended = true;
      return;
    }
    try {
      consume(JSON.parse(data));
    } catch {
      invalid = true;
    }
  };
  return {
    responseCompleted: () => responseCompleted,
    chunk: (bytes: Uint8Array) => {
      if (invalid) {
        return;
      }
      buffer += decoder.decode(bytes, { stream: true });
      // Bound the observer independently; forwarding may continue without accounting coverage.
      if (buffer.length > 8 * 1024 * 1024) {
        invalid = true;
        buffer = '';
        return;
      }
      if (!streaming) {
        return;
      }
      buffer = buffer.replace(/\r\n/gu, '\n');
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        event(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
      }
    },
    finish(complete: boolean) {
      buffer += decoder.decode();
      if (!invalid) {
        if (streaming && buffer.trim()) {
          event(buffer);
        }
        if (!streaming) {
          try {
            consume(JSON.parse(buffer));
          } catch {
            invalid = true;
          }
        }
      }
      buffer = '';
      if ((!complete && !responseCompleted) || !ended || invalid) {
        return { usage: null, model, tier };
      }
      const totalInput =
        operation === 'messages'
          ? measured.input_tokens
          : (measured.input_tokens ?? measured.prompt_tokens);
      const output = measured.output_tokens ?? measured.completion_tokens;
      if (totalInput === undefined || output === undefined) {
        return { usage: null, model, tier };
      }
      const cacheRead =
        measured.cache_read_input_tokens ??
        measured.prompt_cache_hit_tokens ??
        measured.input_tokens_details?.cached_tokens ??
        measured.prompt_tokens_details?.cached_tokens ??
        0;
      const write1h = measured.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const writeTotal = measured.cache_creation_input_tokens ?? 0;
      if (writeTotal > 0 && !measured.cache_creation) {
        tier = 'unknown_cache_write_ttl';
      }
      const hosted =
        hostedCalls +
        Object.values(measured.server_tool_use ?? {}).reduce<number>(
          (sum, count) => sum + (typeof count === 'number' ? count : 0),
          0,
        );
      if (hosted > 0) {
        tier = 'hosted_tool_use';
      }
      const normalized = tokenUsageSchema.safeParse({
        input: operation === 'messages' ? totalInput : totalInput - cacheRead,
        output,
        cache_read: cacheRead,
        cache_write: writeTotal - write1h,
        cache_write_1h: write1h,
        ...(hosted > 0 ? { hosted_tool_requests: hosted } : {}),
      });
      return { usage: normalized.success ? normalized.data : null, model, tier };
    },
  };
};
