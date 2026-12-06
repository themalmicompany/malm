-- The cross-tenant reader for controller discovery. It owns the functions
-- below, so it bypasses the forced tenant RLS they must look past.
--
-- Only a superuser may create or alter a role with BYPASSRLS, so this
-- migration (and the fresh baseline) must run as the superuser migrator; the
-- baseline's runtime roles all stay NOBYPASSRLS, and no other role is created
-- with this attribute. The existence guard mirrors the baseline, so applying
-- the file against a database whose role already exists (for example after a
-- partial run) does not fail.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'malm_discovery') THEN
    CREATE ROLE malm_discovery NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA malm TO malm_discovery;
--> statement-breakpoint
GRANT SELECT ON malm.executions, malm.organizations, malm.analyses TO malm_discovery;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_materializations(wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, malm
AS $$
  SELECT e.org_id, e.id
  FROM malm.executions e
  JOIN malm.organizations o ON o.id = e.org_id
  WHERE NOT e.is_materialized
    AND e.cancel_requested_at IS NULL
    AND e.status IN ('queued', 'preparing')
    AND o.status = 'active'
  ORDER BY e.updated_at, e.id
  LIMIT GREATEST(0, LEAST(wanted_limit, 256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_materializations(integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_materializations(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_materializations(integer) TO malm_controller;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_analyses(wanted_controller uuid, wanted_limit integer)
RETURNS TABLE(org_id uuid, analysis_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, malm
AS $$
  SELECT a.org_id, a.id
  FROM malm.analyses a
  WHERE (a.status = 'queued' AND a.controller_id IS NULL
    AND EXISTS (SELECT 1 FROM malm.organizations o WHERE o.id = a.org_id AND o.status = 'active'))
    OR (a.controller_id = wanted_controller AND
      (a.status IN ('preparing', 'running')
       OR (a.status IN ('completed', 'error', 'cancelled') AND a.released_at IS NULL)
       OR (a.status = 'recovery_required' AND a.message IN (
         'Interrupted by a platform restart; recovering the analyst''s output.',
         'Original reviewer output needs recovery; no model replay is authorized.'))))
  ORDER BY CASE WHEN a.status = 'recovery_required' THEN a.updated_at ELSE a.created_at END, a.id
  LIMIT GREATEST(0, LEAST(wanted_limit, 256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_analyses(uuid, integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_analyses(uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_analyses(uuid, integer) TO malm_controller;

--> statement-breakpoint
ALTER POLICY "organizations_controller" ON malm.organizations USING ("id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "connections_controller" ON malm.connections USING ("org_id" = current_setting('malm.org_id', true)::uuid AND kind = 'static' AND status = 'active');
--> statement-breakpoint
ALTER POLICY "executions_controller" ON malm.executions USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "execution_requests_controller" ON malm.execution_requests USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "execution_states_controller" ON malm.execution_states USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "attempts_controller" ON malm.attempts USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "trial_actions_controller" ON malm.trial_actions USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "analyses_controller" ON malm.analyses USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "report_timings_controller" ON malm.report_timings USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
ALTER POLICY "model_grants_controller" ON malm.model_grants USING ("org_id" = current_setting('malm.org_id', true)::uuid) WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
GRANT SELECT ON malm.execution_states, malm.attempts TO malm_discovery;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_attempt_executions(wanted_execution uuid, wanted_per_execution integer, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, malm
AS $$
  SELECT e.org_id, e.id
  FROM malm.executions e
  JOIN malm.organizations o ON o.id = e.org_id
  JOIN malm.execution_states s ON s.org_id = e.org_id AND s.execution_id = e.id
  WHERE (wanted_execution IS NULL OR e.id = wanted_execution)
    AND wanted_per_execution > 0 AND e.is_materialized AND s.preparation IS NOT NULL AND e.cancel_requested_at IS NULL
    AND e.status IN ('queued', 'preparing', 'running') AND o.status = 'active'
    AND EXISTS (SELECT 1 FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id
      AND a.request_id=e.current_request_id AND a.status='queued' AND a.controller_id IS NULL
      AND a.released_at IS NULL)
  ORDER BY COALESCE(e.last_admission_at, e.created_at), e.created_at, e.id
  LIMIT GREATEST(0, LEAST(wanted_limit, 256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_attempt_executions(uuid, integer, integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_attempt_executions(uuid, integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_attempt_executions(uuid, integer, integer) TO malm_controller;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_recovery_executions(wanted_controller uuid, after_execution uuid, after_trial text, after_attempt integer, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, malm
AS $$
  SELECT DISTINCT ON (a.execution_id) a.org_id, a.execution_id
  FROM malm.attempts a
  WHERE a.controller_id = wanted_controller
    AND (a.released_at IS NULL OR a.capture->>'release_receipt_pending'='true')
    AND (after_execution IS NULL OR (a.execution_id,a.trial_id,a.attempt)>(after_execution,after_trial,after_attempt))
  ORDER BY a.execution_id, a.trial_id, a.attempt
  LIMIT GREATEST(0, LEAST(wanted_limit, 256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_recovery_executions(uuid, uuid, text, integer, integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_recovery_executions(uuid, uuid, text, integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_recovery_executions(uuid, uuid, text, integer, integer) TO malm_controller;

--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_reviews(wanted_controller uuid, excluded_executions uuid[], excluded_reviews text[], wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, malm
AS $$
  SELECT DISTINCT e.org_id, e.id
  FROM malm.trial_actions t
  JOIN malm.executions e ON e.org_id=t.org_id AND e.id=t.execution_id
  JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=t.request_id
  JOIN malm.attempts a ON a.org_id=t.org_id AND a.execution_id=t.execution_id
    AND a.trial_id=t.trial_id AND a.attempt=t.attempt AND a.request_id=t.request_id
  WHERE a.controller_id=wanted_controller AND e.id <> ALL(excluded_executions)
    AND (e.id::text||':'||t.trial_id) <> ALL(excluded_reviews)
    AND a.released_at IS NOT NULL AND t.native_checkpoint=a.checkpoint
    AND r.id=e.current_request_id AND r.kind IN ('submit','rerun')
    AND (t.automatic_action IS NOT NULL OR t.state='queued')
  ORDER BY e.org_id,e.id
  LIMIT GREATEST(0, LEAST(wanted_limit, 256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_reviews(uuid, uuid[], text[], integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_reviews(uuid, uuid[], text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_reviews(uuid, uuid[], text[], integer) TO malm_controller;
--> statement-breakpoint
GRANT SELECT ON malm.execution_requests, malm.trial_actions TO malm_discovery;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_preparations(wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT e.org_id,e.id FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id JOIN malm.organizations o ON o.id=e.org_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE s.preparation IS NULL AND (s.action IS NULL OR s.action->'scope'->>'request_id'<>e.current_request_id::text) AND r.kind='submit' AND e.status IN ('queued','preparing') AND e.cancel_requested_at IS NULL AND o.status='active' ORDER BY e.updated_at,e.id LIMIT GREATEST(0,LEAST(wanted_limit,256)) $$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_preparations(integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_preparations(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_preparations(integer) TO malm_controller;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_action_recoveries(wanted_controller uuid, after_execution uuid, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT e.org_id,e.id FROM malm.execution_states s JOIN malm.executions e ON e.org_id=s.org_id AND e.id=s.execution_id WHERE s.action IS NOT NULL AND s.action->'scope'->>'request_id'=e.current_request_id::text AND s.action->'scope'->>'controller_id'=wanted_controller::text AND s.action->>'phase'<>'trials' AND s.action->>'state'<>'finished' AND NOT (s.action->>'phase'='report' AND s.action->>'state'='unknown' AND e.status IN ('completed','failed','cancelled')) AND (after_execution IS NULL OR s.execution_id>after_execution) ORDER BY s.execution_id LIMIT GREATEST(0,LEAST(wanted_limit,256)) $$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_action_recoveries(uuid,uuid,integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_action_recoveries(uuid,uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_action_recoveries(uuid,uuid,integer) TO malm_controller;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_saved_actions(wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT e.org_id,e.id FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id JOIN malm.organizations o ON o.id=e.org_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE (s.action IS NULL OR s.action->'scope'->>'request_id'<>e.current_request_id::text) AND r.kind IN ('grade','review','render') AND e.status IN ('queued','stopping') AND (o.status='active' OR e.cancel_requested_at IS NOT NULL) ORDER BY e.updated_at,e.id LIMIT GREATEST(0,LEAST(wanted_limit,256)) $$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_saved_actions(integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_saved_actions(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_saved_actions(integer) TO malm_controller;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_reports(wanted_controller uuid, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT e.org_id,e.id FROM malm.executions e JOIN malm.execution_requests r ON r.org_id=e.org_id AND r.id=e.current_request_id LEFT JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id WHERE jsonb_typeof(e.selection->'manifest')='object' AND NOT EXISTS(SELECT 1 FROM malm.trial_actions t WHERE t.org_id=e.org_id AND t.execution_id=e.id AND (t.automatic_action IS NOT NULL OR (t.request_id=e.current_request_id AND (t.state IN ('queued','requested','unknown') OR (t.reviewer->>'placement_requested'='true' AND t.reviewer->'release_proof'='null'::jsonb))))) AND ((s.action IS NOT NULL AND s.action->'scope'->>'request_id'=e.current_request_id::text AND s.action->'scope'->>'controller_id'=wanted_controller::text AND s.action->>'state'='finished' AND s.action->>'phase' IN ('trials','saved','preparation')) OR ((s.action IS NULL OR s.action->'scope'->>'request_id'<>e.current_request_id::text) AND ((s.preparation IS NULL AND e.cancel_requested_at IS NOT NULL) OR r.kind='rerun'))) AND e.status IN ('completed','failed','cancelled','unknown','finalizing','stopping') AND NOT EXISTS(SELECT 1 FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.released_at IS NULL) ORDER BY e.updated_at,e.id LIMIT GREATEST(0,LEAST(wanted_limit,256)) $$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_reports(uuid,integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_reports(uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_reports(uuid,integer) TO malm_controller;
--> statement-breakpoint
CREATE FUNCTION malm.pending_controller_expired_executions(wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT DISTINCT org_id,execution_id FROM malm.attempts WHERE controller_id IS NOT NULL AND lease_expires_at<=clock_timestamp() AND released_at IS NULL AND status NOT IN ('completed','failed','cancelled','unknown') ORDER BY org_id,execution_id LIMIT GREATEST(0,LEAST(wanted_limit,256)) $$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_expired_executions(integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_expired_executions(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_expired_executions(integer) TO malm_controller;

--> statement-breakpoint
CREATE FUNCTION malm.controller_node_hold_references(wanted_node text, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$
  SELECT DISTINCT org_id,execution_id FROM (
    SELECT a.org_id,a.execution_id FROM malm.attempts a
      WHERE a.pod_identity->>'node_uid'=wanted_node
        AND (a.released_at IS NULL OR a.retention_state<>'released' OR a.capture->>'release_receipt_pending'='true')
    UNION ALL
    SELECT t.org_id,t.execution_id FROM malm.trial_actions t
      WHERE t.reviewer->'identity'->>'node_uid'=wanted_node
        AND t.reviewer->'placement_requested'='true'::jsonb AND t.reviewer->'release_proof'='null'::jsonb
    UNION ALL
    SELECT a.org_id,a.execution_id FROM malm.analyses a
      WHERE a.reviewer->'identity'->>'node_uid'=wanted_node
        AND a.reviewer->'placement_requested'='true'::jsonb AND a.reviewer->'release_proof'='null'::jsonb
  ) candidate_rows
  LIMIT GREATEST(0,LEAST(wanted_limit,256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.controller_node_hold_references(text,integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.controller_node_hold_references(text,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.controller_node_hold_references(text,integer) TO malm_controller;

--> statement-breakpoint
CREATE FUNCTION malm.controller_analysis_waiting()
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT coalesce(floor(extract(epoch FROM now() - min(a.created_at))),0)::int FROM malm.analyses a WHERE a.status IN ('queued','preparing') AND a.cancel_requested_at IS NULL $$;
--> statement-breakpoint
ALTER FUNCTION malm.controller_analysis_waiting() OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.controller_analysis_waiting() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.controller_analysis_waiting() TO malm_controller;

--> statement-breakpoint
GRANT SELECT ON malm.model_grants TO malm_discovery;
--> statement-breakpoint
CREATE FUNCTION malm.resolve_model_grant(wanted_nonce text)
RETURNS TABLE(scope jsonb, issued_at double precision)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT g.scope, extract(epoch from g.created_at)::double precision FROM malm.model_grants g WHERE g.nonce_sha256=wanted_nonce AND g.expires_at>clock_timestamp() $$;
--> statement-breakpoint
ALTER FUNCTION malm.resolve_model_grant(text) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.resolve_model_grant(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.resolve_model_grant(text) TO malm_gateway;

--> statement-breakpoint
-- The controller's memory reserve counts every attempt it still holds. The
-- controller's own role sees only the current tenant, so the count must cross
-- every organization; only the aggregate leaves this function.
CREATE FUNCTION malm.controller_held_attempts(wanted_controller uuid)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT count(*)::integer FROM malm.attempts a WHERE a.controller_id=wanted_controller AND a.released_at IS NULL $$;
--> statement-breakpoint
ALTER FUNCTION malm.controller_held_attempts(uuid) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.controller_held_attempts(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.controller_held_attempts(uuid) TO malm_controller;

--> statement-breakpoint
-- The controller's metrics count every held attempt across organizations; the
-- caller's own observation list is the only per-trial input.
CREATE FUNCTION malm.controller_attempt_counts(wanted_controller uuid, observed jsonb)
RETURNS TABLE(status text, retention_state text, count integer, unobserved_running integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$
  SELECT a.status,a.retention_state,count(*)::integer,
    count(*) FILTER (WHERE a.status='running' AND NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset(observed) AS live(execution_id uuid, trial_id text, attempt_no int)
      WHERE (live.execution_id,live.trial_id,live.attempt_no)=(a.execution_id,a.trial_id,a.attempt)
    ))::integer AS unobserved_running
  FROM malm.attempts a
  JOIN malm.executions e ON e.org_id=a.org_id AND e.id=a.execution_id
  WHERE a.released_at IS NULL AND (a.controller_id=wanted_controller OR a.controller_id IS NULL)
  GROUP BY a.status,a.retention_state
$$;
--> statement-breakpoint
ALTER FUNCTION malm.controller_attempt_counts(uuid,jsonb) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.controller_attempt_counts(uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.controller_attempt_counts(uuid,jsonb) TO malm_controller;

--> statement-breakpoint
-- A bounded scan for completed executions whose preparation layout may be
-- reclaimed. It returns only ids; the caller re-reads each candidate in an
-- organization-scoped transaction and re-checks the same eligibility there.
CREATE FUNCTION malm.pending_controller_cleanup_executions(after_execution uuid, wanted_limit integer)
RETURNS TABLE(org_id uuid, execution_id uuid, evaluation_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$
  SELECT e.org_id, e.id, e.evaluation_id
  FROM malm.executions e
  JOIN malm.execution_states s ON s.org_id=e.org_id AND s.execution_id=e.id
  WHERE e.status='completed'
    AND s.result_head IS NOT NULL AND s.prepared_image IS NOT NULL
    AND s.action->>'state'='finished'
    AND NOT EXISTS (SELECT 1 FROM malm.attempts a WHERE a.org_id=e.org_id AND a.execution_id=e.id AND a.released_at IS NULL)
    AND (after_execution IS NULL OR e.id > after_execution)
  ORDER BY e.id
  LIMIT GREATEST(0, LEAST(wanted_limit, 256))
$$;
--> statement-breakpoint
ALTER FUNCTION malm.pending_controller_cleanup_executions(uuid,integer) OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.pending_controller_cleanup_executions(uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.pending_controller_cleanup_executions(uuid,integer) TO malm_controller;

--> statement-breakpoint
-- The publisher needs the paths that consume the connection key, not the
-- organization that owns it. One aggregate keeps the operator out of the
-- tenant-scoped connection rows.
GRANT SELECT ON malm.connections TO malm_discovery;
--> statement-breakpoint
CREATE FUNCTION malm.publication_connections_present()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT EXISTS (SELECT 1 FROM malm.connections c WHERE c.status='active') $$;
--> statement-breakpoint
ALTER FUNCTION malm.publication_connections_present() OWNER TO malm_discovery;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.publication_connections_present() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.publication_connections_present() TO malm_operator;
