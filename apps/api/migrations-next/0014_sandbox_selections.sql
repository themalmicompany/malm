-- One sandbox choice per organization: `kubernetes` (the default, when there is no row) or a
-- Harbor provider with the `sandbox` secret that holds its API key. `provider` stays plain text
-- so a Harbor upgrade needs no migration; the API validates it. The secret reference uses the
-- tenant `(org_id, id)` pair; hard-deleting that secret removes the row, so the organization
-- reads as the default again. The trailing block adds the FORCE RLS and GRANT statements
-- Drizzle does not emit.
CREATE TABLE "malm"."sandbox_selections" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"provider" text DEFAULT 'kubernetes' NOT NULL,
	"secret_id" uuid,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_selections_provider_check" CHECK ("malm"."sandbox_selections"."provider" ~ '^[a-z][a-z0-9-]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "malm"."sandbox_selections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "malm"."sandbox_selections" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "malm"."sandbox_selections" ADD CONSTRAINT "sandbox_selections_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "malm"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "malm"."secrets" ADD CONSTRAINT "secrets_org_id_id_key" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "malm"."sandbox_selections" ADD CONSTRAINT "sandbox_selections_org_id_secret_id_fkey" FOREIGN KEY ("org_id","secret_id") REFERENCES "malm"."secrets"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "sandbox_selections_tenant" ON "malm"."sandbox_selections" AS PERMISSIVE FOR ALL TO "malm_api" USING ("malm"."sandbox_selections"."org_id" = current_setting('malm.org_id')::uuid) WITH CHECK ("malm"."sandbox_selections"."org_id" = current_setting('malm.org_id')::uuid);--> statement-breakpoint
CREATE POLICY "sandbox_selections_controller" ON "malm"."sandbox_selections" AS PERMISSIVE FOR SELECT TO "malm_controller" USING ("malm"."sandbox_selections"."org_id" = current_setting('malm.org_id', true)::uuid);
--> statement-breakpoint
GRANT SELECT, INSERT ON "malm"."sandbox_selections" TO "malm_api";--> statement-breakpoint
GRANT UPDATE ("provider", "secret_id", "updated_at") ON "malm"."sandbox_selections" TO "malm_api";--> statement-breakpoint
GRANT SELECT ON "malm"."sandbox_selections" TO "malm_controller";
