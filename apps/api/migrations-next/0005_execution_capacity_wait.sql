-- The controller records why it holds queued trials when the machine has no
-- memory or disk headroom, so execution status can say so instead of looking hung.
ALTER TABLE "malm"."execution_states" ADD COLUMN "capacity_wait" jsonb;--> statement-breakpoint
GRANT UPDATE (capacity_wait) ON malm.execution_states TO malm_controller;
