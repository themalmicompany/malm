import { pgRole, pgSchema } from 'drizzle-orm/pg-core';

/** The product schema; every tenant table lives here. */
export const malm = pgSchema('malm');

/**
 * Runtime roles. The baseline creates every role with `IF NOT EXISTS`; the
 * migrator owns the objects, so these definitions only name the roles that
 * policies target.
 */
export const api = pgRole('malm_api').existing();
export const executionController = pgRole('malm_controller').existing();
/** Model gateway; now also records metering rows. */
export const gateway = pgRole('malm_gateway').existing();
export const operator = pgRole('malm_operator').existing();
/** Better Auth's restricted identity role. */
export const authRole = pgRole('malm_auth').existing();
