-- Every existing connection is delivered into trials, so existing rows become `trial`.
ALTER TABLE "malm"."connections" ADD COLUMN "use" text DEFAULT 'trial' NOT NULL;--> statement-breakpoint
ALTER TABLE "malm"."connections" ALTER COLUMN "use" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "malm"."connections" ADD CONSTRAINT "connections_use_check" CHECK ("use" IN ('trial', 'model', 'sandbox'));
