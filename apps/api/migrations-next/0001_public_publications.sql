CREATE FUNCTION malm.public_publication(wanted_kind text, wanted_slug text)
RETURNS TABLE(slug text, approved jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'malm'
AS $$
  SELECT p.slug, p.state->'approved'
  FROM malm.publications p
  JOIN malm.organizations o ON o.id = p.org_id
  WHERE wanted_kind IN ('report', 'definition')
    AND p.subject_kind = CASE wanted_kind WHEN 'report' THEN 'execution' ELSE 'evaluation' END
    AND p.slug = wanted_slug
    AND p.visibility = 'public'
    AND p.withdrawn_at IS NULL
    AND p.state->>'phase' = 'published'
    AND p.state->'approved' IS NOT NULL
    AND o.status = 'active'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION malm.public_publication(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION malm.public_publication(text, text) TO malm_api;
