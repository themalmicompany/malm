-- Model spending budgets are removed: the gateway no longer reserves or settles
-- calls, so its allocation sweep and the budget columns go.
DROP FUNCTION malm.releasable_model_allocations(jsonb,integer);--> statement-breakpoint
DROP INDEX "malm"."attempts_model_allocation";--> statement-breakpoint
DROP INDEX "malm"."trial_actions_model_allocation";--> statement-breakpoint
DROP INDEX "malm"."analyses_model_allocation";--> statement-breakpoint
ALTER TABLE "malm"."attempts" DROP COLUMN "model_budget";--> statement-breakpoint
ALTER TABLE "malm"."trial_actions" DROP COLUMN "model_budget";--> statement-breakpoint
ALTER TABLE "malm"."analyses" DROP COLUMN "model_budget";--> statement-breakpoint
-- Stored execution limits drop their model call and token fields, which the
-- strict resource schema no longer accepts.
UPDATE "malm"."execution_requests" SET "resources" = "resources" - 'model_calls' - 'model_tokens';
