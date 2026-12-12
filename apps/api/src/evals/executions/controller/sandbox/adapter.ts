import type { z } from 'zod';
import type {
  ControllerPlacement,
  ControllerScope,
  controllerReviewerCaptureSchema,
  KubernetesControlRequest,
  Sandbox,
  SandboxIntent,
  SandboxProof,
} from '@malm/eval-contracts';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { kubernetesSandbox } from './kubernetes.ts';

// shortcut: the saved operation is still the Kubernetes helper request; #144 PR 3 replaces it.
type Operation = KubernetesControlRequest;

/** `ended` means the sandbox can no longer become ready. */
export type SandboxObservation =
  { state: 'absent' } | { state: 'pending' | 'ready'; sandbox: Sandbox; ended: boolean };

/**
 * What the controller needs from a trial or reviewer sandbox. `operation` is the saved launch
 * request; each call names the sandbox by it and, once recorded, by its identity. Stored
 * records are opaque: only the adapter reads `spec`, `detail` or a proof's contents, and it
 * rejects a record of another kind or a malformed one with `SANDBOX_RECORD_INVALID`.
 */
export type SandboxAdapter = {
  /** Plan the sandbox and name it before anything is created. */
  plan: (config: ExecutionControllerConfig, operation: Operation) => Promise<SandboxIntent>;
  /** Create the sandbox once; an uncertain create is observed, never repeated. */
  place: (config: ExecutionControllerConfig, operation: Operation) => Promise<SandboxObservation>;
  /** Find the sandbox by its recorded identity, or by the operation's name and labels. */
  observe: (
    config: ExecutionControllerConfig,
    operation: Operation,
    sandbox?: Sandbox,
  ) => Promise<SandboxObservation>;
  stop: (
    config: ExecutionControllerConfig,
    operation: Operation,
    sandbox: Sandbox,
  ) => Promise<SandboxProof>;
  /** Delete the sandbox's workspace once its evidence is acknowledged. */
  release: (
    config: ExecutionControllerConfig,
    operation: Operation,
    acknowledged: { sandbox: Sandbox; acknowledgementSha256: string },
  ) => Promise<SandboxProof>;
  /** Remove a sandbox whose task never started, with no acknowledgement. */
  removeUnstarted: (
    config: ExecutionControllerConfig,
    operation: Operation,
    sandbox: Sandbox,
  ) => Promise<SandboxProof>;
  /** Prove that nothing from the operation exists. */
  confirmAbsent: (
    config: ExecutionControllerConfig,
    operation: Operation,
    sandbox: Sandbox | null,
  ) => Promise<SandboxProof>;
  /** Read a stopped reviewer's output. */
  captureReviewer: (
    config: ExecutionControllerConfig,
    operation: Operation,
    sandbox: Sandbox | null,
  ) => Promise<z.infer<typeof controllerReviewerCaptureSchema>>;

  /** The intent is the one `plan` makes for this operation. */
  plannedFor: (intent: SandboxIntent, operation: Operation) => boolean;
  /** The sealed controller release the sandbox was planned with. */
  artifact: (intent: SandboxIntent) => string;
  /** `observed` is `recorded` with at most new facts added, such as its host binding. */
  refines: (recorded: Sandbox, observed: Sandbox) => boolean;
  /** The sandbox is the one the intent names. */
  names: (intent: SandboxIntent, sandbox: Sandbox) => boolean;
  /** The sandbox is bound to a host, so it may be running. */
  placed: (sandbox: Sandbox) => boolean;
  /** The sandbox's host and workspace are bound, so its task may start. */
  startable: (sandbox: Sandbox) => boolean;
  /** The proof shows this sandbox stopped. */
  stopped: (proof: SandboxProof, sandbox: Sandbox) => boolean;
  /**
   * The proof shows this sandbox's workspace deleted, after the given acknowledgement or,
   * with `null`, without one.
   */
  released: (
    proof: SandboxProof,
    sandbox: Sandbox,
    acknowledgementSha256: string | null,
  ) => boolean;
  /** The proof shows nothing was placed for this unplaced sandbox, or for none. */
  absent: (proof: SandboxProof, sandbox: Sandbox | null) => boolean;
  /** The reviewer capture was read from this sandbox. */
  capturedFrom: (
    capture: z.infer<typeof controllerReviewerCaptureSchema>,
    sandbox: Sandbox,
  ) => boolean;
  // shortcut: the trial runtime's grant still carries the pod and launch intent; #144 PR 3 removes it.
  grant: (scope: ControllerScope, intent: SandboxIntent, sandbox: Sandbox) => ControllerPlacement;
};

/** The controller's sandbox provider. Kubernetes is the only one. */
export const sandbox: SandboxAdapter = kubernetesSandbox;
