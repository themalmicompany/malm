import type { ActorPrincipal } from '@malm/contracts';
import type { buildServers } from '../../server.ts';

const unused = (): never => {
  throw new Error('This test does not exercise built-in identity.');
};

/** The built-in identity `buildServers` requires, for tests that never authenticate through it. */
export const unusedBuiltIn: Pick<
  Parameters<typeof buildServers>[0],
  'builtInAuth' | 'verifyBuiltInApiKey' | 'builtInApiKeys' | 'builtInCli'
> = {
  builtInAuth: { handler: () => Promise.resolve(new Response(null, { status: 404 })) },
  verifyBuiltInApiKey: (): Promise<ActorPrincipal> => unused(),
  builtInApiKeys: { create: unused, list: unused, revoke: unused },
  builtInCli: { verify: unused, userIdentity: () => Promise.resolve({}), requireAdmin: unused },
};
