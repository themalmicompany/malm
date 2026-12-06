-- Fleets and node holds had no writer: no controller registered a fleet, so every
-- pause and node-protection gate read an empty table. Drop them with the
-- node-hold reference reader that only their release path used.
DROP FUNCTION malm.controller_node_hold_references(text,integer);--> statement-breakpoint
DROP POLICY "controller_fleets_controller" ON "malm"."controller_fleets" CASCADE;--> statement-breakpoint
DROP TABLE "malm"."controller_fleets" CASCADE;--> statement-breakpoint
DROP POLICY "node_holds_controller" ON "malm"."node_holds" CASCADE;--> statement-breakpoint
DROP TABLE "malm"."node_holds" CASCADE;
