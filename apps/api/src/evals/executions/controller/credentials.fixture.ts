import { vi, type Mock } from 'vitest';
import { openDatabase } from '../../../database/connection.ts';
import {
  controllerActionClaimSchema,
  controllerScopeSchema,
  mtestEvalConfigSchema,
} from '@malm/eval-contracts';

/** The credential resolver's host boundaries; each test file mocks these modules with these doubles. */
type WithAttempt = (
  pool: unknown,
  scope: unknown,
  work: (client: unknown, row: unknown, startable: boolean) => Promise<unknown>,
) => Promise<unknown>;
type WithAction = (
  pool: unknown,
  scope: unknown,
  work: (client: unknown, row: unknown, action: unknown) => Promise<unknown>,
) => Promise<unknown>;

export const host: {
  lookup: Mock<(name: string) => Promise<{ address: string; family: number }[]>>;
  loadCipher: Mock;
  optionalFact: Mock;
  saveFact: Mock;
  withAttempt: Mock<WithAttempt>;
  withAction: Mock<WithAction>;
  scopeConnections: Mock<(client: unknown, orgId: string) => Promise<void>>;
  readConnections: Mock<
    (client: unknown, read: { orgId: string; config: unknown }) => Promise<unknown[]>
  >;
  provider: Mock<(url: unknown, options: unknown) => Promise<Response>>;
} = {
  lookup: vi.fn<(name: string) => Promise<{ address: string; family: number }[]>>(),
  loadCipher: vi.fn(),
  optionalFact: vi.fn(),
  saveFact: vi.fn(),
  withAttempt: vi.fn<WithAttempt>(),
  withAction: vi.fn<WithAction>(),
  scopeConnections: vi.fn<(client: unknown, orgId: string) => Promise<void>>(),
  readConnections:
    vi.fn<(client: unknown, read: { orgId: string; config: unknown }) => Promise<unknown[]>>(),
  provider: vi.fn<(url: unknown, options: unknown) => Promise<Response>>(),
};

/** A locked preparation action that `controllerActionEligible` accepts unless the row says otherwise. */
export const lockedAction = (row: { organization_live: boolean; cancelled: boolean }) =>
  host.withAction.mockImplementation((_pool, _scope, work) =>
    work(undefined, row, {
      state: 'claimed',
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    }),
  );

export const resetCredentialHost = () => {
  vi.resetAllMocks();
  host.optionalFact.mockResolvedValue(null);
  host.withAttempt.mockImplementation((_pool, _scope, work) => work(undefined, {}, true));
  lockedAction({ organization_live: true, cancelled: false });
  host.scopeConnections.mockResolvedValue(undefined);
};

export const resolve = (answers: Record<string, string[]>) => {
  host.lookup.mockImplementation((name) =>
    Promise.resolve((answers[name] ?? []).map((address) => ({ address, family: 4 }))),
  );
};

export const company = {
  id: 'malm',
  name: 'Malm',
  logo_url: 'https://example.invalid/logo.svg',
  product: { id: 'mtest', name: 'MTEST' },
};
export const scopeFor = (orgId: string) =>
  controllerScopeSchema.parse({
    org_id: orgId,
    execution_id: orgId,
    request_id: orgId,
    controller_id: orgId,
    controller_epoch: 1,
    trial_id: 'scenario-0-coding-agent-0-repeat-1',
    attempt: 1,
  });
export const actionScopeFor = (orgId: string) =>
  controllerActionClaimSchema.parse({
    org_id: orgId,
    evaluation_id: orgId,
    execution_id: orgId,
    request_id: orgId,
    controller_id: orgId,
    action_revision: 1,
  });
export const evaluationFor = (
  env: Record<string, unknown>,
  interfaceValue: Record<string, unknown> = { kind: 'cli', command: 'example' },
) =>
  mtestEvalConfigSchema.parse({
    name: 'Fixture evaluation',
    evaluation_id: 'fixture-evaluation',
    company,
    source: { kind: 'npm', package: 'example', version: '1.0.0' },
    interface: interfaceValue,
    env: { MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' }, ...env },
    agents: [
      {
        kind: 'codex',
        model: 'gpt-5.5',
        auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'observe',
        prompt: 'Update the fixture.',
        requirements: [{ id: 'req-1', kind: 'file', path: 'out.txt', expect: { exists: true } }],
      },
    ],
  });

export const pool = () => openDatabase('postgresql://fixture@127.0.0.1:1/malm');
