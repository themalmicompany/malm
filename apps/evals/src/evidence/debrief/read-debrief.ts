import type { z } from 'zod';
import { parseJson, type JsonValue } from '@malm/contracts';
import type { EvidenceSource } from '../utils/read-evidence-file.ts';
import { frictionItemSchema, helpfulItemSchema, interfaceUsageSchema } from './debrief.schema.ts';
import {
  jsonArraySchema,
  jsonObjectSchema,
  textSchema,
  type Conversation,
  type DebriefEvidence,
  type Reference,
} from './read-debrief.schema.ts';
export type { DebriefEvidence } from './read-debrief.schema.ts';

const readItems = <T>(
  value: JsonValue | undefined,
  schema: z.ZodType<T>,
  section: string,
): { items: T[]; issues: string[] } => {
  const source = jsonArraySchema.safeParse(value);
  if (!source.success) {
    return { items: [], issues: [`${section} is missing or is not an array.`] };
  }
  const items: T[] = [];
  const issues: string[] = [];
  for (const [index, entry] of source.data.entries()) {
    const parsed = schema.safeParse(entry);
    if (parsed.success) {
      items.push(parsed.data);
    } else {
      issues.push(`${section} item ${String(index + 1)} has an invalid format and was ignored.`);
    }
  }
  return { items, issues };
};

/** Interpret only the debrief conversation. Original response bytes remain in its source file. */
export const readDebrief = (
  source: EvidenceSource<Conversation>,
  active = false,
): DebriefEvidence => {
  const reference: Reference = { path: source.path };
  if (source.status !== 'available') {
    return {
      status: source.status,
      reference,
      reason: `Debrief conversation is ${source.reason}.`,
    };
  }
  const index = source.data.steps.findLastIndex((step) => step.source === 'agent');
  const step = source.data.steps[index];
  if (!step || step.tool_calls?.length) {
    return {
      status: active ? 'pending' : 'unavailable',
      reference,
      reason: 'No final agent feedback response was recorded in the debrief conversation.',
    };
  }
  reference.pointer = `/steps/${String(index)}/message`;
  const message = textSchema.safeParse(step.message);
  if (!message.success) {
    return {
      status: active ? 'pending' : 'invalid',
      reference,
      reason: 'The final debrief response is not text containing a JSON object.',
    };
  }
  try {
    // Some agents wrap valid JSON in Markdown despite the prompt. Only
    // unwrap a single whole-response fence; never extract JSON from extra prose.
    const text = message.data.trim();
    const fencedJson = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    const object = jsonObjectSchema.safeParse(parseJson(fencedJson?.[1] ?? text));
    if (!object.success) {
      return {
        status: 'invalid',
        reference,
        reason: 'The debrief response is valid JSON but is not a JSON object.',
      };
    }
    const friction = readItems(object.data['friction'], frictionItemSchema, 'friction');
    const helpful = readItems(object.data['helpful'], helpfulItemSchema, 'helpful');
    const usage = interfaceUsageSchema.safeParse(object.data['interface_usage']);
    const issues = [
      ...friction.issues,
      ...helpful.issues,
      ...(usage.success ? [] : ['interface_usage has an invalid format and was ignored.']),
    ];
    return {
      status: 'available',
      attribution: 'agent_reported',
      reference,
      data: {
        interface_usage: usage.success ? usage.data : null,
        friction: friction.items,
        helpful: helpful.items,
        issues,
      },
    };
  } catch {
    return {
      status: active ? 'pending' : 'invalid',
      reference,
      reason: 'The final debrief response is not valid JSON. The original response is retained.',
    };
  }
};
