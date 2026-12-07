-- The controller delivers an OAuth Connection's access token to an HTTP MCP trial. It reads
-- active OAuth rows of its tenant and may only store the rotated token the refresh produced.
ALTER POLICY "connections_controller" ON malm.connections USING ("org_id" = current_setting('malm.org_id', true)::uuid AND kind IN ('static', 'oauth2') AND status = 'active');--> statement-breakpoint
CREATE POLICY "connections_controller_refresh" ON "malm"."connections" AS PERMISSIVE FOR UPDATE TO "malm_controller" USING ("org_id" = current_setting('malm.org_id', true)::uuid AND kind = 'oauth2' AND status = 'active') WITH CHECK ("org_id" = current_setting('malm.org_id', true)::uuid AND kind = 'oauth2' AND status = 'active');--> statement-breakpoint
GRANT UPDATE (encrypted_token, key_id, check_status, checked_at) ON malm.connections TO malm_controller;
