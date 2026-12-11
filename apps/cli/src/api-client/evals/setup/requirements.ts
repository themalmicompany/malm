import { observationConnectionReference } from '@malm/eval-contracts';
import type { EvalConfigDraft } from '@malm/eval-contracts';

type RequirementContext = {
  pinned: EvalConfigDraft;
  connectionChecks: Record<string, string>;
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
  check_status: context.connectionChecks[ref.name] ?? 'not_checked',
  field: ref.field,
  delivery: binding.delivery,
  ...(ref.id
    ? {}
    : {
        next_action: {
          argv: [
            'malm',
            ...context.continuationOptions,
            'connections',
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
    ref.kind === 'connection'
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

/** The connection setup reports when the pinned config references any connection. */
export const connectionRequirements = (context: RequirementContext) => {
  const { pinned } = context;
  return Object.values(pinned.env ?? {}).some((ref) => ref.kind === 'connection') ||
    observationConnectionReference(pinned).length > 0
    ? {
        connection_requirements: [
          ...environmentRequirements(context),
          ...observationConnectionReference(pinned).flatMap((ref) => [
            requirement(ref, context, {
              environmentVariable: 'observation.read_connection',
              delivery: { observation: 'linear_mtest_update' },
              destination: () => 'https://api.linear.app',
            }),
          ]),
        ],
      }
    : {};
};
