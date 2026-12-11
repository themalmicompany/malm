-- Renames keep every row, grant and policy; only the names change.
ALTER TABLE "malm"."connections" RENAME TO "secrets";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_pkey" TO "secrets_pkey";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_org_id_name_key" TO "secrets_org_id_name_key";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_revision_check" TO "secrets_revision_check";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_kind_auth_check" TO "secrets_kind_auth_check";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_use_check" TO "secrets_use_check";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_kind_check" TO "secrets_kind_check";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_status_check" TO "secrets_status_check";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_check_status_check" TO "secrets_check_status_check";--> statement-breakpoint
ALTER TABLE "malm"."secrets" RENAME CONSTRAINT "connections_org_id_fkey" TO "secrets_org_id_fkey";--> statement-breakpoint
ALTER POLICY "connections_tenant" ON "malm"."secrets" RENAME TO "secrets_tenant";--> statement-breakpoint
ALTER POLICY "connections_controller" ON "malm"."secrets" RENAME TO "secrets_controller";--> statement-breakpoint
ALTER POLICY "connections_controller_refresh" ON "malm"."secrets" RENAME TO "secrets_controller_refresh";--> statement-breakpoint
-- A SQL function body names its table as text, so it is rewritten for the renamed table; owner and grants stay.
ALTER FUNCTION malm.publication_connections_present() RENAME TO publication_secrets_present;--> statement-breakpoint
CREATE OR REPLACE FUNCTION malm.publication_secrets_present()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, malm
AS $$ SELECT EXISTS (SELECT 1 FROM malm.secrets c WHERE c.status='active') $$;
