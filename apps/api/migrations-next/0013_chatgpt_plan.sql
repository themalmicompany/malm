ALTER TABLE "malm"."executions" ADD COLUMN "uses_claude_plan" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "malm"."executions" ADD COLUMN "uses_chatgpt_plan" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- On main uses_plan_auth placed Claude Code agents on the plan; keep in-flight executions there.
UPDATE "malm"."executions" SET "uses_claude_plan" = "uses_plan_auth";
