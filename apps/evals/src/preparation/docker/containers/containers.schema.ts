import { z } from 'zod';
import {
  sha256Schema,
  containerIdentitySchema,
  containerImageIdSchema,
} from '@malm/eval-contracts';
export {
  containerIntentSchema,
  containerIssuedSchema,
  containerCreatedSchema,
  containerRunningSchema,
  containerAuthorizedSchema,
  containerRemovedSchema,
  containerFenceSchema,
} from '@malm/eval-contracts';

export const containerExecutionSchema = z
  .object({
    env: z.record(z.string(), z.string().optional()).optional(),
    encoding: z.enum(['buffer', 'utf8']).optional(),
    maxBuffer: z
      .number()
      .int()
      .positive()
      .max(128 * 1024 ** 2)
      .optional(),
    signal: z.instanceof(AbortSignal).optional(),
    logPath: z.string().startsWith('/').max(4096).optional(),
  })
  .strict();
export type ContainerExecution = z.infer<typeof containerExecutionSchema>;
export const containerEngineVersionSchema = z.object({
  Version: z.literal('29.9.2'),
  GitCommit: z.literal('0367cbe'),
  ApiVersion: z.literal('1.56'),
});
export const containerCreateReplySchema = z.object({ Id: z.string().regex(/^[a-f0-9]{64}$/u) });
export const containerEmptyReplySchema = z.null();
export const containerEngineInfoSchema = z.object({
  CgroupDriver: z.literal('systemd'),
  CgroupVersion: z.literal('2'),
  OSType: z.literal('linux'),
});
export const containerDiagnosticSchema = z
  .object({
    schema_version: z.literal(1),
    container_id: z.string(),
    log_sha256: z.string(),
    bytes: z.number().int().nonnegative().max(65536),
    truncated: z
      .boolean()
      .describe(
        'Byte-cap truncation of a last-200-lines snapshot; false does not promise full log history.',
      ),
    exit_code: z.number().int(),
  })
  .strict();
export const containerAttachmentStateSchema = z.object({
  failure: z.string(),
  exited: z.boolean(),
  closed: z.boolean(),
  code: z.number().int().nullable(),
});
const strings = z
  .array(z.string())
  .nullable()
  .transform((value) => value ?? []);
export const imageInspectionSchema = z.object({
  Id: containerImageIdSchema,
  Os: z.literal('linux'),
  Architecture: z.enum(['amd64', 'arm64']),
  Config: z.object({
    Env: strings.default([]),
    Entrypoint: strings.default([]),
    Cmd: strings.default([]),
    WorkingDir: z.string().default(''),
    User: z.string().default(''),
    Labels: z
      .record(z.string(), z.string())
      .nullish()
      .transform((value) => value ?? {}),
    Volumes: z.record(z.string(), z.json()).nullable().optional(),
  }),
});
export const containerConfigSchema = z.object({
  Image: z.string(),
  Env: strings,
  Entrypoint: strings,
  Cmd: strings,
  WorkingDir: z.string(),
  User: z.string(),
  Labels: z.record(z.string(), z.string()),
  OpenStdin: z.boolean(),
  StdinOnce: z.boolean(),
  Tty: z.boolean(),
  AttachStdin: z.boolean(),
  AttachStdout: z.boolean(),
  AttachStderr: z.boolean(),
  StopSignal: z.string(),
  Healthcheck: z.object({ Test: z.array(z.string()) }),
});
export const containerHostSchema = z.object({
  AutoRemove: z.boolean(),
  Privileged: z.boolean(),
  RestartPolicy: z.object({ Name: z.string(), MaximumRetryCount: z.number() }),
  NetworkMode: z.string(),
  Memory: z.number(),
  MemorySwap: z.number(),
  NanoCpus: z.number(),
  PidsLimit: z.number(),
  CapDrop: strings,
  CapAdd: strings,
  SecurityOpt: strings,
  CgroupParent: z.string(),
  CgroupnsMode: z.string(),
  ReadonlyRootfs: z.boolean(),
  Tmpfs: z.record(z.string(), z.string()).optional(),
  PidMode: z.string(),
  IpcMode: z.string(),
  UTSMode: z.string(),
  UsernsMode: z.string(),
  Binds: strings,
  PublishAllPorts: z.boolean(),
  Devices: z
    .array(z.json())
    .nullable()
    .transform((value) => value ?? []),
  DeviceRequests: z
    .array(z.json())
    .nullable()
    .transform((value) => value ?? []),
  LogConfig: z.object({ Type: z.string(), Config: z.record(z.string(), z.string()) }),
});
export const containerInspectionSchema = z.object({
  Id: containerIdentitySchema,
  Name: z.string(),
  Image: imageInspectionSchema.shape.Id,
  Config: containerConfigSchema,
  HostConfig: containerHostSchema,
  Mounts: z.array(
    z.object({ Type: z.string(), Source: z.string(), Destination: z.string(), RW: z.boolean() }),
  ),
  State: z.object({
    Running: z.boolean(),
    Paused: z.boolean(),
    Restarting: z.boolean(),
    Pid: z.number().int().nonnegative(),
    ExitCode: z.number().int(),
    OOMKilled: z.boolean(),
    Status: z.string(),
    StartedAt: z.string(),
    FinishedAt: z.string(),
  }),
});
export const containerLastStateSchema = z
  .object({
    schema_version: z.literal(1),
    created_sha256: sha256Schema,
    container_id: containerIdentitySchema,
    state: containerInspectionSchema.shape.State,
    cgroup: z.string(),
    diagnostic_complete: z
      .boolean()
      .describe(
        'Final bounded diagnostic snapshot after settled Start and terminal exit; never full log history.',
      ),
  })
  .strict();
export const containerDeleteIssuedSchema = z
  .object({
    schema_version: z.literal(1),
    created_sha256: sha256Schema,
    last_state_sha256: sha256Schema,
    requested_at: z.iso.datetime(),
  })
  .strict();
export const containerConflictSchema = z
  .object({
    schema_version: z.literal(1),
    intent_sha256: sha256Schema,
    reason: z.literal('NAME_CONFLICT'),
  })
  .strict();
export const containerFailureCodeSchema = z.enum([
  'OWNED_CONTAINER_INVALID',
  'OWNED_CONTAINER_ENGINE',
  'OWNED_CONTAINER_UNCERTAIN',
  'OWNED_CONTAINER_FAILED',
  'OWNED_CONTAINER_HELD',
]);
export class OwnedContainerError extends Error {
  constructor(
    readonly code: z.infer<typeof containerFailureCodeSchema>,
    readonly status: number | null = null,
    readonly uncertain = false,
  ) {
    super(`Preparation container failed: ${code}. Preserve its ownership and evidence.`);
    this.name = 'OwnedContainerError';
  }
}
