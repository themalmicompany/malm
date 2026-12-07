-- The agent that reviews a trial or analyzes an execution is chosen once, when the work is
-- accepted, from the models the gateway serves for review. Controller, gateway and pods read
-- this value; nothing recomputes it. Existing rows keep today's behavior: the agent reviews itself.
ALTER TABLE "malm"."executions" ADD COLUMN "review_agents" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "malm"."executions" SET "review_agents" = "config"->'agents';--> statement-breakpoint
ALTER TABLE "malm"."analyses" ADD COLUMN "reviewer_agent" jsonb;--> statement-breakpoint
UPDATE "malm"."analyses" SET "reviewer_agent" = "source"->'config'->'agents'->"reviewer_index";--> statement-breakpoint
ALTER TABLE "malm"."analyses" ALTER COLUMN "reviewer_agent" SET NOT NULL;
