-- Reviews and analyses follow each agent's own credential, so no execution-wide review flag
-- and no frozen reviewer list remain.
ALTER TABLE "malm"."executions" DROP COLUMN "uses_plan_auth";--> statement-breakpoint
ALTER TABLE "malm"."executions" DROP COLUMN "review_agents";
