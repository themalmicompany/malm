import { observationSecretReference } from '@malm/eval-contracts';
import type { EvalConfigDraft } from '@malm/eval-contracts';

type RequirementContext = {
  pinned: EvalConfigDraft;
  secretChecks: Record<string, string>;
  continuationOptions: string[];
};

type Reference = {
  name: string;
  field: string;
  id?: string | undefined;
  revision?: number | undefined;
};

const requirement = (
  ref: Reference,
  context: RequirementContext,
  binding: {
    environmentVariable: string;
    delivery: Record<string, string>;
    destination: () => string;
  },
) => ({
  name: ref.name,
  environment_variable: binding.environmentVariable,
  pinned_revision: ref.revision ?? null,
  check_status: context.secretChecks[ref.name] ?? 'not_checked',
  field: ref.field,
  delivery: binding.delivery,
  ...(ref.id
    ? {}
    : {
        next_action: {
          argv: [
            'malm',
            ...context.continuationOptions,
            'secrets',
            'add',
            ref.name,
            '--field',
            ref.field,
            '--destination',
            binding.destination(),
            '--secret-stdin',
          ],
        },
      }),
});

const environmentRequirements = (context: RequirementContext) => {
  const { pinned } = context;
  return Object.entries(pinned.env ?? {}).flatMap(([name, ref]) =>
    ref.kind === 'secret'
      ? [
          requirement(ref, context, {
            environmentVariable: name,
            delivery: { environment: name },
            destination: () =>
              pinned.interface.kind === 'mcp-http'
                ? new URL(pinned.interface.url).origin
                : 'HTTPS_ORIGIN_REQUIRED',
          }),
        ]
      : [],
  );
};

/** The secret setup reports when the pinned config references any secret. */
export const secretRequirements = (context: RequirementContext) => {
  const { pinned } = context;
  return Object.values(pinned.env ?? {}).some((ref) => ref.kind === 'secret') ||
    observationSecretReference(pinned).length > 0
    ? {
        secret_requirements: [
          ...environmentRequirements(context),
          ...observationSecretReference(pinned).flatMap((ref) => [
            requirement(ref, context, {
              environmentVariable: 'observation.read_secret',
              delivery: { observation: 'linear_mtest_update' },
              destination: () => 'https://api.linear.app',
            }),
          ]),
        ],
      }
    : {};
};
