import { vi } from 'vitest';
import type { Transaction } from './connection.ts';

/** Stands in for the tenant-scoped transaction handed to `inOrganization` callbacks. */
export const tenantClient = vi.fn<() => Transaction>();
