import { z } from 'zod';

const recordSchema = z.record(z.string(), z.unknown());

export const manifestSchema = z.looseObject({
  kind: z.string().optional(),
  type: z.string().optional(),
  name: z.string().optional(),
  image: z.string().optional(),
  command: z.array(z.string()).optional(),
  args: z.array(z.string()).optional(),
  metadata: recordSchema.optional(),
  spec: recordSchema.optional(),
  data: recordSchema.optional(),
  stringData: recordSchema.optional(),
  securityContext: recordSchema.optional(),
  resources: recordSchema.optional(),
  env: z
    .array(
      z.looseObject({
        name: z.string().optional(),
        value: z.string().optional(),
        valueFrom: recordSchema.optional(),
      }),
    )
    .optional(),
  ports: z
    .array(
      z.looseObject({
        name: z.string().optional(),
        containerPort: z.number().optional(),
        port: z.number().optional(),
        targetPort: z.union([z.string(), z.number()]).optional(),
        protocol: z.string().optional(),
      }),
    )
    .optional(),
  volumeMounts: z
    .array(
      z.looseObject({
        name: z.string().optional(),
        mountPath: z.string().optional(),
        subPath: z.string().optional(),
        readOnly: z.boolean().optional(),
      }),
    )
    .optional(),
  volumes: z.array(z.looseObject({ name: z.string().optional() })).optional(),
});

export const manifestListSchema = z.array(manifestSchema);

/** Loose nested maps (rules, volumes, projected sources) stay unknown but typed. */
export const looseRecordSchema = z.record(z.string(), z.unknown());
export const looseRecordListSchema = z.array(looseRecordSchema);

export type Manifest = z.infer<typeof manifestSchema>;

/** A string list from a rendered rule, or none when the field is absent or malformed. */
export const ruleStringsSchema = z.array(z.string()).catch([]);
