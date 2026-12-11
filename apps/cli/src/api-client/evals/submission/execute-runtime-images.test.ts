import { beforeEach, expect, test, vi } from 'vitest';
import { CliError } from '../../../errors.ts';
import { executeEvaluation } from './execute.ts';

const mocks = vi.hoisted(() => ({
  order: new Array<string>(),
  ensure: vi.fn(),
  localOrigin: vi.fn(),
}));
const origin = 'http://127.0.0.1:3100';
const evaluation = '20000000-0000-4000-8000-000000000002';
vi.mock('../../account.ts', () => ({
  loadAccount: () =>
    Promise.resolve({
      origin,
      profile: 'local',
      key: 'fixture-only-key',
      identity: { organization: { id: '20000000-0000-4000-8000-000000000001' } },
    }),
}));
vi.mock('../../origin.ts', () => ({ readyLocalServerOrigin: mocks.localOrigin }));
vi.mock('../setup/definition.ts', () => ({
  scopeFor: () => ({}),
  readDefinition: () =>
    Promise.resolve({ config: { agents: [{ kind: 'claude' }, { kind: 'codex' }] } }),
}));
vi.mock('../../../server/runtime-images.ts', () => ({ ensureEvalRuntimeImages: mocks.ensure }));
vi.mock('./execute-plan-secret.ts', () => ({
  connectedPlans: () => Promise.resolve({ claude: false, chatgptModels: undefined, keyModels: [] }),
}));
vi.mock('./execute-request.ts', () => ({
  parseExecuteOptions: (raw: object) => raw,
  selectionFor: () => undefined,
  createReceipt: () => {
    mocks.order.push('receipt');
    return Promise.reject(
      new CliError({ code: 'EXECUTION_UNAVAILABLE', message: 'stop', hint: '' }),
    );
  },
}));

const execute = () =>
  executeEvaluation({ profile: 'local', allowLoopbackHttp: true }, { evaluation, dryRun: false });

beforeEach(() => {
  mocks.order.length = 0;
  mocks.ensure.mockReset();
  mocks.ensure.mockImplementation(() => {
    mocks.order.push('images');
    return Promise.resolve();
  });
  mocks.localOrigin.mockResolvedValue(origin);
});

test('an eval on the local server waits for the images of its own agents before the receipt', async () => {
  await expect(execute()).rejects.toMatchObject({ message: 'stop' });
  expect(mocks.ensure).toHaveBeenCalledWith(
    expect.any(Function),
    ['claude', 'codex'],
    expect.any(Function),
  );
  expect(mocks.order).toStrictEqual(['images', 'receipt']);
});

test('an eval on another server waits for nothing', async () => {
  mocks.localOrigin.mockResolvedValue('http://127.0.0.1:9999');
  await expect(execute()).rejects.toMatchObject({ message: 'stop' });
  expect(mocks.order).toStrictEqual(['receipt']);
});

test('a failure that is not a CliError becomes SERVER_IMAGE_PULL_FAILED', async () => {
  mocks.ensure.mockRejectedValue(new Error('spawn docker ENOENT'));
  await expect(execute()).rejects.toMatchObject({
    code: 'SERVER_IMAGE_PULL_FAILED',
    message: 'The runtime images this eval needs could not be prepared: spawn docker ENOENT',
  });
  expect(mocks.order).toStrictEqual([]);
});
