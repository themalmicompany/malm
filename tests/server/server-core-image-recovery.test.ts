import { describe, expect, test, vi } from 'vitest';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { k3dImage } from '../../apps/cli/src/server/images.ts';
import {
  defaultRespond,
  runner,
  runningServer,
  source,
  useServerEnvironment,
} from './server.fixture.ts';

vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: vi.fn(),
  listCredentialProfiles: vi.fn(() => Promise.resolve([])),
}));

useServerEnvironment();

describe('server up core image recovery', () => {
  test('up re-imports a core image that eviction or image GC removed from every node', async () => {
    const dependencies = { portInUse: () => Promise.resolve(false), importRetryDelayMs: 0 };
    const first = runner(defaultRespond);
    await serverUp({ source }, { ...dependencies, run: first.run });
    let imports = 0;
    const rerun = runner((argv) => {
      if (argv.includes(k3dImage) && argv.includes('import')) {
        imports += 1;
      }
      // The nodes lost the image: crictl lists nothing until this run imports it again.
      return argv[0] === 'docker' && argv[1] === 'exec' && argv[3] === 'crictl' && imports === 0
        ? { stdout: JSON.stringify({ images: null }) }
        : runningServer(argv);
    });
    const result = await serverUp({ source }, { ...dependencies, run: rerun.run });
    expect(result.origin).toBe('http://127.0.0.1:3100');
    expect(rerun.calls.filter((argv) => argv.includes('import'))).toHaveLength(1);
  });
});
