-- A secret now holds one value instead of named fields. Stored payloads and static
-- `auth.fields` use the old shape and cannot be read, so existing secrets are removed
-- and must be added again with `malm secrets add`.
DELETE FROM "malm"."secrets";--> statement-breakpoint
-- Stored eval configs reference a secret as { "secret": name }. Their pins pointed at the
-- removed rows, so they are dropped and `malm eval setup` pins the new secret again.
CREATE FUNCTION pg_temp.secret_reference(reference jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE
AS $$ SELECT CASE WHEN reference->>'kind' IN ('secret', 'connection')
  THEN jsonb_build_object('secret', reference->>'name') ELSE reference END $$;--> statement-breakpoint
CREATE FUNCTION pg_temp.secret_config(config jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE
AS $$ SELECT config
  || CASE WHEN jsonb_typeof(config->'env') = 'object' THEN jsonb_build_object('env',
      (SELECT COALESCE(jsonb_object_agg(key, pg_temp.secret_reference(value)), '{}'::jsonb)
        FROM jsonb_each(config->'env'))) ELSE '{}'::jsonb END
  || CASE WHEN jsonb_typeof(config->'scenarios') = 'array' THEN jsonb_build_object('scenarios',
      (SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(scenario->'observation'->'read_secret') = 'object'
          THEN jsonb_set(scenario, '{observation,read_secret}',
            pg_temp.secret_reference(scenario->'observation'->'read_secret'))
          ELSE scenario END ORDER BY position), '[]'::jsonb)
        FROM jsonb_array_elements(config->'scenarios') WITH ORDINALITY AS item(scenario, position)))
    ELSE '{}'::jsonb END $$;--> statement-breakpoint
UPDATE "malm"."evaluations" SET "config" = pg_temp.secret_config("config")
  WHERE "config" <> pg_temp.secret_config("config");--> statement-breakpoint
UPDATE "malm"."executions" SET "config" = pg_temp.secret_config("config")
  WHERE "config" <> pg_temp.secret_config("config");
