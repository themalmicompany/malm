import { z } from 'zod';

/** Shapes the recording host reads from collaborator arguments to print a trace entry. */
export const traceObjectSchema = z.record(z.string(), z.unknown());
export const traceListSchema = z.array(z.unknown());
export const traceTextSchema = z.string();
