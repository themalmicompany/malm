import { expect, test, vi } from 'vitest';
import { opencodeVersion } from '../../../agents/opencode/installation.ts';

const execute = vi.hoisted(() => vi.fn());
vi.mock('../../../preparation/docker/runner.ts', () => ({ executePreparationDocker: execute }));
import { prepareReviewRuntime } from '../runtime/prepare-runtime.ts';

test('reviewer version inspection uses a non-root writable home with networking disabled', async () => {
  const imageId = `sha256:${'a'.repeat(64)}`;
  execute
    .mockResolvedValueOnce({ stdout: imageId, stderr: '' })
    .mockResolvedValueOnce({ stdout: imageId, stderr: '' })
    .mockResolvedValueOnce({ stdout: `${opencodeVersion}\n`, stderr: '' });
  const runtime = await prepareReviewRuntime({
    kind: 'opencode',
    model: 'deepseek/deepseek-flash',
    auth: { kind: 'api-key', key_env: 'DEEPSEEK_API_KEY' },
  });
  const image: unknown = expect.stringMatching(/^malm-judge:[a-f0-9]{64}$/u);
  expect(execute.mock.calls).toStrictEqual([
    [['image', 'inspect', '--format', '{{.Id}}', image]],
    [['image', 'inspect', '--format', '{{.Id}}', image]],
    [
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '1000:1000',
        '--env',
        'HOME=/home/malm',
        image,
        'opencode',
        '--version',
      ],
    ],
  ]);
  expect(runtime).toStrictEqual({
    image_id: imageId,
    client_version: opencodeVersion,
    rewardkit_version: '0.2.3',
  });
});
