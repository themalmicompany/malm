-- Runs after the migrations, as the migrator role. The migrations create every
-- runtime role without a login; this gives each service the password the
-- compose project hands it, then records that the schema belongs to the API
-- image that just migrated it.
\getenv api_password API_DB_PASSWORD
\getenv operator_password OPERATOR_DB_PASSWORD
\getenv auth_password AUTH_DB_PASSWORD
\getenv controller_password CONTROLLER_DB_PASSWORD
\getenv artifact MALM_API_IMAGE
ALTER ROLE malm_api LOGIN PASSWORD :'api_password';
ALTER ROLE malm_operator LOGIN PASSWORD :'operator_password';
ALTER ROLE malm_auth LOGIN PASSWORD :'auth_password';
ALTER ROLE malm_controller LOGIN PASSWORD :'controller_password';
CREATE TABLE IF NOT EXISTS public.malm_schema_complete (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  artifact text,
  completed_at timestamptz NOT NULL
);
ALTER TABLE public.malm_schema_complete
  ADD COLUMN IF NOT EXISTS artifact text;
GRANT SELECT ON public.malm_schema_complete
  TO malm_api, malm_controller, malm_operator;
INSERT INTO public.malm_schema_complete (id, artifact, completed_at)
  VALUES (true, :'artifact', now())
  ON CONFLICT (id) DO UPDATE
    SET artifact = EXCLUDED.artifact,
        completed_at = EXCLUDED.completed_at;
