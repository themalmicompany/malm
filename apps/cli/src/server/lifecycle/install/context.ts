import type { z } from 'zod';
import type { HostPlatform } from '../../platform.ts';
import type {
  ModelGatewayConfig,
  ModelProviderKeys,
  ProviderKeyAnswer,
} from '../../model-gateway.ts';
import type { runProcess } from '../../process.ts';
import type { ServerState, serverUpOptionsSchema } from '../../server.schema.ts';
import type { enginePlatformImages } from '../../server-images.ts';
import type { ServerAdminIdentity } from '../admin.ts';
import type { signInAsAdmin } from '../sign-in.ts';
import type { verifyLocalTrialApparmor } from '../node-health.ts';
import type { ServerPhase, ToolTarget } from '../names.ts';

export type InstallDependencies = {
  run?: typeof runProcess;
  /** Test-only override for the first admin's sign-in, which needs HTTP and the credential store. */
  signIn?: typeof signInAsAdmin;
  portInUse?: (port: number) => Promise<boolean>;
  cwd?: string;
  progress?: (phase: ServerPhase) => void;
  /** Human stderr lines inside a phase, such as per-image build progress. */
  log?: (message: string) => void;
  /** Reuse an already imported image instead of building one (server reset). */
  imageTag?: string;
  /** The installed CLI package root, where a release bundles `server-images.json`. */
  packageRoot?: string;
  platform?: HostPlatform;
  /** Whether a hidden key prompt may run; the commands pass the human mode. */
  stdinIsTty?: boolean;
  /** Test-only override for the hidden provider key prompt. */
  providerPrompt?: (message: string) => Promise<ProviderKeyAnswer>;
  /** Reset preflights its requested keys before touching an older release. */
  providerKeys?: ModelProviderKeys;
  /** Pause between image import attempts; tests set it to 0. */
  importRetryDelayMs?: number;
  /** Test-only override for the node health wait. */
  sleep?: (ms: number) => Promise<unknown>;
};

/** What the preflight decided, before any cluster work. */
export type InstallContext = {
  run: typeof runProcess;
  dependencies: InstallDependencies;
  progress: (phase: ServerPhase) => void;
  log: (message: string) => void;
  options: z.infer<typeof serverUpOptionsSchema>;
  admin: ServerAdminIdentity;
  source: string;
  existing: ServerState | undefined;
  port: number;
  socket: string;
  target: ToolTarget;
  clusterExists: boolean;
  registryExists: boolean;
  released: Awaited<ReturnType<typeof enginePlatformImages>> | undefined;
};

export type TrialApparmor = Awaited<ReturnType<typeof verifyLocalTrialApparmor>>;

/** What a run knows once the cluster exists and its images are published. */
export type InstallState = {
  record: ServerState;
  tag: string;
  gatewayConfig: ModelGatewayConfig | undefined;
  apparmor: TrialApparmor | undefined;
};
