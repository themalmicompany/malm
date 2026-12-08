import { vi } from 'vitest';
import type * as adminModule from '../../apps/cli/src/server/lifecycle/admin.ts';

// A first `server up` creates the admin in the cluster and signs the CLI in over HTTP and the
// credential store. Suites that drive `up` with a mocked process runner have none of these, so
// they get a successful admin step. Suites that test the admin command's argv call `vi.unmock` on
// the admin module; the one suite that signs in for real loads it with `vi.importActual`.
vi.mock('../../apps/cli/src/server/lifecycle/admin.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof adminModule>()),
  createAdmin: vi.fn(() =>
    Promise.resolve({
      command: 'create-admin' as const,
      organization: { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' },
      passwordSet: true,
    }),
  ),
}));
vi.mock('../../apps/cli/src/server/lifecycle/sign-in.ts', () => ({
  signInAsAdmin: vi.fn(() => Promise.resolve({ signed_in: true })),
}));
