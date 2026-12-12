-- Stored records name a sandbox opaquely: {kind, id, labels, detail} for a sandbox, {kind, name,
-- labels, created_at, spec} for a launch intent and {kind, observed_at, detail} for a proof. Only
-- the sandbox's adapter reads `spec`, `detail` or a proof's contents. Existing Kubernetes records
-- convert in place, so held attempts and reviewers keep their identity and proofs, and the rename
-- keeps the controller's column grant.
ALTER TABLE "malm"."attempts" RENAME COLUMN "pod_identity" TO "sandbox";--> statement-breakpoint
CREATE FUNCTION pg_temp.sandbox_proof(proof jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(proof) = 'object' AND NOT proof ? 'kind'
    THEN jsonb_build_object('kind', 'kubernetes', 'observed_at', proof->'observed_at',
      'detail', proof - 'observed_at')
    ELSE COALESCE(proof, 'null'::jsonb) END
$$;--> statement-breakpoint
CREATE FUNCTION pg_temp.sandbox_intent(intent jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN intent ? 'pod_name'
    THEN jsonb_build_object('kind', 'kubernetes', 'name', intent->'pod_name',
      'labels', jsonb_build_object('malm.io/intent', intent->'intent_id'),
      'created_at', intent->'created_at', 'spec', intent - 'intent_id' - 'pod_name' - 'created_at')
    ELSE intent END
$$;--> statement-breakpoint
CREATE FUNCTION pg_temp.sandbox_identity(pod jsonb, intent jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN pod ? 'uid'
    THEN jsonb_build_object('kind', 'kubernetes', 'id', pod->'uid',
      'labels', jsonb_strip_nulls(jsonb_build_object('malm.io/intent', intent->'intent_id')),
      'detail', pod - 'uid')
    ELSE pod END
$$;--> statement-breakpoint
UPDATE "malm"."attempts" SET
  "sandbox" = pg_temp.sandbox_identity("sandbox", "launch_intent"),
  "launch_intent" = pg_temp.sandbox_intent("launch_intent")
WHERE "launch_intent" ? 'pod_name';--> statement-breakpoint
UPDATE "malm"."attempts" SET "capture" = jsonb_set(jsonb_set("capture",
  '{stop_proof}', pg_temp.sandbox_proof("capture"->'stop_proof')),
  '{release_proof}', pg_temp.sandbox_proof("capture"->'release_proof'))
WHERE jsonb_typeof("capture") = 'object';--> statement-breakpoint
UPDATE "malm"."attempts" SET "failure" = jsonb_set("failure", '{proof}', pg_temp.sandbox_proof("failure"->'proof'))
WHERE "failure"->>'protocol' = 'controller_interrupted_runtime_v1';--> statement-breakpoint
UPDATE "malm"."attempts" SET "failure" = pg_temp.sandbox_proof("failure")
WHERE "failure" ?& array['identity', 'node_runtime_absent'];--> statement-breakpoint
UPDATE "malm"."trial_actions" SET "reviewer" = "reviewer" || jsonb_build_object(
  'intent', pg_temp.sandbox_intent("reviewer"->'intent'),
  'identity', pg_temp.sandbox_identity("reviewer"->'identity', "reviewer"->'intent'),
  'stop_proof', pg_temp.sandbox_proof("reviewer"->'stop_proof'),
  'release_proof', pg_temp.sandbox_proof("reviewer"->'release_proof'))
WHERE "reviewer"->'intent' ? 'pod_name';--> statement-breakpoint
UPDATE "malm"."analyses" SET "reviewer" = "reviewer" || jsonb_build_object(
  'intent', pg_temp.sandbox_intent("reviewer"->'intent'),
  'identity', pg_temp.sandbox_identity("reviewer"->'identity', "reviewer"->'intent'),
  'stop_proof', pg_temp.sandbox_proof("reviewer"->'stop_proof'),
  'release_proof', pg_temp.sandbox_proof("reviewer"->'release_proof'))
WHERE "reviewer"->'intent' ? 'pod_name';--> statement-breakpoint
UPDATE "malm"."execution_states" SET "result_head" = jsonb_set("result_head", '{stop_proof}', pg_temp.sandbox_proof("result_head"->'stop_proof'))
WHERE "result_head" ? 'stop_proof';
