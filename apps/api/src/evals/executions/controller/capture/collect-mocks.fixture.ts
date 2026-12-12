import { vi, type Mock } from 'vitest';
import type * as ControllerModel from '../model.ts';

/** Route capture collection's collaborators to fakes. Import before `./collect.ts`. */
const host = vi.hoisted(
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
 * The no-DAC controller host. Fact publication, custody renames and the sealed
 * spool all run against the same fake kernel permissions the rehearsal host has.
 */
vi.mock('node:fs/promises', async () => {
  const { runtimeHostFileSystem } = await import('../runtime-host.fixture.ts');
  return runtimeHostFileSystem();
});
vi.mock('./work.ts', () => ({
  readControllerCaptureWork: host.readWork,
}));
vi.mock('./compute-download.ts', () => ({ downloadComputeCapture: host.download }));
vi.mock('./outcome.ts', () => ({ readCaptureOutcome: host.readOutcome }));
vi.mock('../model.ts', () => ({ readControllerCaptureSecrets: host.readSecrets }));
vi.mock('../runtime/child.ts', () => ({
  runBoundedChild: host.runChild,
}));

export { host };
