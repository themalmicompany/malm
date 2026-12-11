import { z } from 'zod';

const uid = z.uuid();

/** The environment's placement: both objects by UID and the node kubelet's pid limit. */
export const childPlacedSchema = z
  .object({
    namespace: z.string(),
    name: z.string(),
    uid,
    policy_uid: uid,
    node_name: z.string().min(1).max(253),
    node_uid: z.string().min(1).max(128),
    observed_pod_pids_limit: z.number().int().nullable(),
  })
  .strict();

/** What a discard removed by this intent's label, and any foreign UID it left untouched. */
export const childDiscardedSchema = z
  .object({ pod_uid: uid.optional(), policy_uid: uid.optional(), foreign_uids: z.array(uid) })
  .strict();

export const childStagedSchema = z
  .object({ staged_bytes: z.number().int().nonnegative() })
  .strict();

/** One run of the sealed entry; stdout still starts with the child's greeting. */
export const childInvokedSchema = z
  .object({ code: z.number().int().nullable(), stdout: z.string(), stderr: z.string() })
  .strict();

const childOutputMissingSchema = z.object({ state: z.literal('missing') }).strict();
const childOutputPresentSchema = z
  .object({
    state: z.literal('present'),
    bytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

export const childExportedSchema = z.discriminatedUnion('state', [
  childOutputMissingSchema,
  childOutputPresentSchema,
]);
