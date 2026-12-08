import { z } from 'zod';

export type SchemaNode = {
  properties?: Record<string, SchemaNode> | undefined;
  additionalProperties?: SchemaNode | boolean | undefined;
  items?: SchemaNode | undefined;
  oneOf?: SchemaNode[] | undefined;
  anyOf?: SchemaNode[] | undefined;
};

// The parts of a JSON Schema node that name fields. A `$ref` node has none: it is a free-form value.
export const schemaNodeSchema: z.ZodType<SchemaNode> = z.lazy(() =>
  z.object({
    properties: z.record(z.string(), schemaNodeSchema).optional(),
    additionalProperties: z.union([schemaNodeSchema, z.boolean()]).optional(),
    items: schemaNodeSchema.optional(),
    oneOf: z.array(schemaNodeSchema).optional(),
    anyOf: z.array(schemaNodeSchema).optional(),
  }),
);

export const uncoveredSchema = z.array(z.string());

export const scenarioSchema = z.json();
export type Scenario = z.infer<typeof scenarioSchema>;
