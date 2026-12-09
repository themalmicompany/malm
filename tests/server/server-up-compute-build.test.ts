import { expect, test } from 'vitest';
import { serverUp } from '../../apps/cli/src/server/lifecycle.ts';
import { defaultRespond, runner, source, useServerEnvironment } from './server.fixture.ts';

useServerEnvironment();

test('a failed compute image build keeps its own code, not the controller one', async () => {
  const { run } = runner((argv, calls) =>
    argv[1]?.endsWith('build-controller-image.sh')
      ? { code: 3, stderr: 'compute build broke\n' }
      : defaultRespond(argv, calls),
  );
  const failure = await serverUp(
    { source },
    { run, portInUse: () => Promise.resolve(false) },
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    code: 'COMPUTE_IMAGE_BUILD_FAILED',
    details: { stage: 'build', stderr: 'compute build broke' },
  });
});
