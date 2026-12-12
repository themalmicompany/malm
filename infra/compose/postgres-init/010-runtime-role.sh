#!/bin/bash
# Runs once, when the bundled database is first initialized: the API role
# exists before the first migration grants it anything.
set -euo pipefail
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=ON_ERROR_STOP=1 <<'SQL'
\getenv api_password API_DB_PASSWORD
SELECT format('CREATE ROLE malm_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD %L', :'api_password') \gexec
SQL
