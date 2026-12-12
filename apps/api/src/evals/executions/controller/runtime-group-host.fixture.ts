import { vi, type Mock } from 'vitest';
import type { ControllerScope } from '@malm/eval-contracts';

/**
 * The mocked collaborators of runControllerTrials the grouped runtime tests share. It imports
 * nothing else, so each `vi.mock` factory can load it while the mocked modules resolve.
 */
export const host: {
  place: Mock<
    (input: {
      scope: ControllerScope;
      contextId: string;
      environment: { apparmor?: string; network?: string; plan_auth?: { plans?: string[] } };
    }) => Promise<unknown>
  >;
  runBoundedChild: Mock<
    (
      config: unknown,
      input: {
        invocation: {
          assignment: {
            directory: string;
            environment: Record<string, string>;
            kubernetes?: { apparmor?: string; candidate_env?: string[] };
          };
        };
        dispatch: (line: string) => Promise<{ status: string }>;
      },
    ) => Promise<{ code: number | null; stdout: string; stderr: string }>
  >;
  kubernetesControl: Mock<
    (
      config: unknown,
      request: {
        operation: string;
        identity?: object;
        scope?: ControllerScope;
      },
    ) => Promise<unknown>
  >;
  saveControllerFact: Mock<(path: string, value: object) => Promise<void>>;
  readControllerWork: Mock<(pool: unknown, scope: ControllerScope) => Promise<unknown>>;
  controllerTargetCredentials: Mock<
    (config: unknown, request: { scope: ControllerScope }) => Promise<unknown>
  >;
  controllerModelCredential: Mock<(request: { owner: ControllerScope }) => Promise<unknown>>;
  holdTrialFinalization: Mock<(...args: unknown[]) => Promise<void>>;
  markTrialUncertain: Mock<(...args: unknown[]) => Promise<void>>;
  renewTrialLease: Mock<(pool: unknown, scope: ControllerScope) => Promise<boolean>>;
} = {
  place: vi.fn(),
  runBoundedChild: vi.fn(),
  kubernetesControl: vi.fn(),
  saveControllerFact: vi.fn(),
  readControllerWork: vi.fn(),
  controllerTargetCredentials: vi.fn(),
  controllerModelCredential: vi.fn(),
  holdTrialFinalization: vi.fn(),
  markTrialUncertain: vi.fn(),
  renewTrialLease: vi.fn(),
};
