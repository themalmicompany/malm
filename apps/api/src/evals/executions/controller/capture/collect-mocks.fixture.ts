import { vi, type Mock } from 'vitest';
import type * as ControllerModel from '../model.ts';

const hoistedHost = vi.hoisted(
  (): {
    writes: string[];
    readWork: Mock<(...args: unknown[]) => Promise<unknown>>;
    readOutcome: Mock<(...args: unknown[]) => Promise<unknown>>;
    readSecrets: Mock<typeof ControllerModel.readControllerCaptureSecrets>;
    runChild: Mock<
      (
        config: unknown,
        input: {
          unit: string;
          directory: string;
          entry: string;
          invocation: unknown;
          computeCapture?: unknown;
        },
        signal: AbortSignal,
      ) => Promise<{ code: number | null; stdout: string; stderr: string }>
    >;
    download: Mock<(...args: unknown[]) => Promise<unknown>>;
  } => ({
    writes: [],
    readWork: vi.fn(),
    readOutcome: vi.fn(),
    readSecrets: vi.fn(),
    runChild: vi.fn(),
    download: vi.fn(),
  }),
);

/**
 * Route the collector's collaborators to the shared host; import before collect.ts.
 * The no-DAC controller host. Fact publication, custody renames and the sealed
 * spool all run against the same fake kernel permissions the rehearsal host has.
 */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('./work.ts', () => ({
  readControllerCaptureWork: hoistedHost.readWork,
}));
vi.mock('./compute-download.ts', () => ({ downloadComputeCapture: hoistedHost.download }));
vi.mock('./outcome.ts', () => ({ readCaptureOutcome: hoistedHost.readOutcome }));
vi.mock('../model.ts', () => ({ readControllerCaptureSecrets: hoistedHost.readSecrets }));
vi.mock('../runtime/child.ts', () => ({
  runBoundedChild: hoistedHost.runChild,
}));

/** The mocked collaborators; tests arrange and inspect them. */
export const host = hoistedHost;
