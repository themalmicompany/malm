import { vi, type Mock } from 'vitest';
import type { reportControllerError } from '../diagnostics.ts';
import type {
  commitControllerPreparation,
  failControllerPreparation,
  requestControllerPreparation,
} from '../actions/preparation.ts';

type Result = { code: number | null; stdout: string; stderr: string };

/** The preparation's host boundaries; each test file mocks these modules with these doubles. */
export const host: Record<
  | 'readWork'
  | 'renew'
  | 'uncertain'
  | 'findReusable'
  | 'reuse'
  | 'pinnedRuntime'
  | 'recoverPod'
  | 'kubectl'
  | 'saveFact'
  | 'credentials'
  | 'validateArchive'
  | 'mkdir'
  | 'lstat'
  | 'stage',
  Mock
> & {
  runChild: Mock<(...args: unknown[]) => Promise<Result>>;
  optionalFact: Mock<(path: string) => Promise<unknown>>;
  reportError: Mock<typeof reportControllerError>;
  requestPreparation: Mock<typeof requestControllerPreparation>;
  fail: Mock<typeof failControllerPreparation>;
  commit: Mock<typeof commitControllerPreparation>;
} = {
  readWork: vi.fn(),
  requestPreparation: vi.fn<typeof requestControllerPreparation>(),
  renew: vi.fn(),
  uncertain: vi.fn(),
  fail: vi.fn<typeof failControllerPreparation>(),
  commit: vi.fn<typeof commitControllerPreparation>(),
  findReusable: vi.fn(),
  reuse: vi.fn(),
  pinnedRuntime: vi.fn(),
  runChild: vi.fn<(...args: unknown[]) => Promise<Result>>(),
  recoverPod: vi.fn(),
  kubectl: vi.fn(),
  optionalFact: vi.fn<(path: string) => Promise<unknown>>(),
  saveFact: vi.fn(),
  credentials: vi.fn(),
  validateArchive: vi.fn(),
  mkdir: vi.fn(),
  lstat: vi.fn(),
  stage: vi.fn(),
  reportError: vi.fn<typeof reportControllerError>(),
};

export const ownershipDouble = () => ({
  readControllerActionWork: host.readWork,
  renewControllerAction: host.renew,
  markControllerActionUncertain: host.uncertain,
});

export const preparationDouble = () => ({
  requestControllerPreparation: host.requestPreparation,
  failControllerPreparation: host.fail,
  commitControllerPreparation: host.commit,
});

export const reuseDouble = () => ({
  findReusableControllerPreparation: host.findReusable,
  reuseControllerPreparation: host.reuse,
});

export const registryDouble = () => ({
  runControllerRegistry: (runtime: unknown, invocation: object, signal: AbortSignal) =>
    host.runChild(runtime, { entry: 'registry.py', invocation }, signal),
});

export const builderDouble = () => ({
  registryCredentials: () => ({}),
  runBuilderPreparation: (runtime: unknown, request: object, signal: AbortSignal) =>
    host.runChild(runtime, { request, invocation: { operation: 'prepare' } }, signal),
  readBuilderExport: () => host.optionalFact('builder-export.json'),
  validateBuilderArchive: host.validateArchive,
});

export const stateDouble = () => ({
  optionalControllerFact: host.optionalFact,
  saveControllerFact: host.saveFact,
});

export const inputsDouble = () => ({
  controllerExecutionRoot: () =>
    '/var/lib/malm/work/orgs/10000000-0000-4000-8000-000000000001/evaluations/10000000-0000-4000-8000-000000000002/executions/10000000-0000-4000-8000-000000000003',
  stageControllerInputs: host.stage,
});
