-- Report discovery and the report claim read this one rule. Discovery used to skip
-- unconfirmed release receipts that the claim refuses, so it offered the report forever.
CREATE FUNCTION malm.report_attempts_held(wanted_org uuid, wanted_execution uuid)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, malm
AS $$ SELECT EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=wanted_org AND a.execution_id=wanted_execution AND (a.released_at IS NULL OR a.capture->>'release_receipt_pending'='true')) $$;
--> statement-breakpoint
ALTER FUNCTION malm.report_attempts_held(uuid,uuid) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.report_attempts_held(uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.report_attempts_held(uuid,uuid) TO malm_controller;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION malm.pending_controller_reports(wanted_controller uuid, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT e.org_id,e.id FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE jsonb_typeof(e.selection->'manifest')='object' AND NOT EXISTS(SELECT 1 FROM malm.trial_actions t WHERE t.org_id=e.org_id AND t.execution_id=e.id AND (t.automatic_action IS NOT NULL OR (t.request_id=e.current_request_id AND (t.state IN ('queued','requested','unknown') OR (t.reviewer->>'placement_requested'='true' AND t.reviewer->'release_proof'='null'::jsonb))))) AND ((s.action IS NOT NULL AND s.action->'scope'->>'request_id'=e.current_request_id::text AND s.action->'scope'->>'controller_id'=wanted_controller::text AND s.action->>'state'='finished' AND s.action->>'phase' IN ('trials','saved','preparation')) OR ((s.action IS NULL OR s.action->'scope'->>'request_id'<>e.current_request_id::text) AND ((s.preparation IS NULL AND e.cancel_requested_at IS NOT NULL) OR r.kind='rerun'))) AND e.status IN ('completed','failed','cancelled','unknown','finalizing','stopping') AND NOT malm.report_attempts_held(e.org_id,e.id) ORDER BY e.updated_at,e.id LIMIT GREATEST(0,LEAST(wanted_limit,256)) $$;
