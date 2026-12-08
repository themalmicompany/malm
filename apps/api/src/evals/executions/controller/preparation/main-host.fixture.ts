import { vi, type Mock } from 'vitest';
import type { reportControllerError } from '../diagnostics.ts';

type Result = { code: number | null; stdout: string; stderr: string };

/** The preparation's host boundaries; each test file mocks these modules with these doubles. */
export const host: Record<
  | 'readWork'
  | 'requestPreparation'
  | 'renew'
  | 'uncertain'
  | 'fail'
  | 'commit'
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
} = {
  readWork: vi.fn(),
  requestPreparation: vi.fn(),
  renew: vi.fn(),
  uncertain: vi.fn(),
  fail: vi.fn(),
  commit: vi.fn(),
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
  requestControllerPreparation: host.requestPreparation,
  renewControllerAction: host.renew,
  markControllerActionUncertain: host.uncertain,
  failControllerPreparation: host.fail,
  commitControllerPreparation: host.commit,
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
