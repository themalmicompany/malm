import type {
  controllerActionClaimSchema,
  EvalConfig,
  inputReferenceSchema,
  PreparationOptions,
  ProviderPreparedImage,
} from '@malm/eval-contracts';
import { kubernetesSandboxProvider, sandboxProviderSchema } from '@malm/contracts';
import type { z } from 'zod';
import type { ExecutionControllerConfig } from '../config.schema.ts';
import { ChildPodError } from '../runtime/child-pod.ts';
import { runBuilderPreparation } from './builder.ts';

/** One candidate image build's frozen inputs, without the sandbox that builds it. */
type CandidateBuildInput = {
  unit: string;
  directory: string;
  scope: Pick<
    z.infer<typeof controllerActionClaimSchema>,
    'org_id' | 'evaluation_id' | 'execution_id'
  >;
  options: PreparationOptions;
  evalConfig: EvalConfig;
  inputManifest: z.infer<typeof inputReferenceSchema>;
};

/** A candidate image build, the sandbox choice that picks where it happens, and the provider's build. */
export type CandidateImageBuildInput = CandidateBuildInput & {
  sandbox: { provider: z.infer<typeof sandboxProviderSchema> };
  /** Absent until step 4b supplies the Harbor and storage wiring. */
  providerImageBuild?: ProviderImageBuild | undefined;
};

/**
 * The provider's build of the Dockerfile Malm writes. It returns the provider's
 * image identity and the hashes of what it built; recording that image is still
 * to come with step 4b.
 */
export type ProviderImageBuild = (input: {
  provider: string;
  build: CandidateBuildInput;
  signal: AbortSignal;
}) => Promise<ProviderPreparedImage>;

export const providerImageBuildUnavailable: ProviderImageBuild = () =>
  Promise.reject(
    new ChildPodError(
      'PREPARATION_SANDBOX_PROVIDER_UNAVAILABLE',
      'Provider image builds are not available yet: keep the organization on the kubernetes sandbox.',
    ),
  );

/** A provider image carries no pod stop proof or registry export to reuse yet. */
export const unrecordedProviderImage = (image: ProviderPreparedImage) =>
  new ChildPodError(
    'PREPARATION_PROVIDER_IMAGE_UNRECORDED',
    `The ${image.provider} provider built ${image.image}, but Malm cannot record a provider image yet.`,
  );

/**
 * Build the candidate image where the sandbox choice says. Kubernetes keeps
 * Malm's in-cluster builder and registry unchanged.
 */
export const runCandidatePreparation = async (
  config: ExecutionControllerConfig,
  input: CandidateImageBuildInput,
  signal: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> => {
  const { sandbox, providerImageBuild = providerImageBuildUnavailable, ...build } = input;
  const provider = sandboxProviderSchema.parse(sandbox.provider);
  if (provider === kubernetesSandboxProvider) {
    return runBuilderPreparation(config, build, signal);
  }
  const image = await providerImageBuild({ provider, build, signal });
  throw unrecordedProviderImage(image);
};
