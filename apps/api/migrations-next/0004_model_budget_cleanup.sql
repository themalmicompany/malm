-- The gateway's cleanup sweep asks which allocation counters belong to released
-- work in any organization. The gateway role is tenant-scoped, so its direct
-- query failed on the unset organization setting. Only candidate ids the caller
-- supplied leave this function.
CREATE FUNCTION malm.releasable_model_allocations(candidates jsonb, grace_seconds integer)
RETURNS TABLE(id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$
  SELECT candidate.id FROM jsonb_array_elements_text(candidates) AS candidate(id)
  WHERE EXISTS(SELECT 1 FROM malm.attempts a WHERE a.model_budget->'allocation'->>'id'=candidate.id
      AND a.controller_id IS NOT NULL AND a.released_at<clock_timestamp()-grace_seconds * interval '1 second'
      AND a.retention_state='released' AND COALESCE(a.capture->>'release_receipt_pending','false')='false'
      AND NOT a.model_budget ? 'in_flight')
    OR EXISTS(SELECT 1 FROM malm.trial_actions s WHERE s.model_budget->'allocation'->>'id'=candidate.id
      AND s.state IN ('verified','failed','cancelled') AND s.reviewer->'release_proof'<>'null'::jsonb
      AND (s.reviewer->'release_proof'->>'observed_at')::timestamptz<clock_timestamp()-grace_seconds * interval '1 second'
      AND NOT s.model_budget ? 'in_flight')
    OR EXISTS(SELECT 1 FROM malm.analyses s WHERE s.model_budget->'allocation'->>'id'=candidate.id
      AND s.released_at<clock_timestamp()-grace_seconds * interval '1 second'
      AND s.status IN ('completed','error','cancelled') AND NOT s.model_budget ? 'in_flight')
$$;
--> statement-breakpoint
ALTER FUNCTION malm.releasable_model_allocations(jsonb,integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.releasable_model_allocations(jsonb,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.releasable_model_allocations(jsonb,integer) TO malm_gateway;
