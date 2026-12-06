import { canonicalJson, toJsonValue } from '@malm/contracts';
import type { JsonValue } from '@malm/contracts';
import type { PreparationOptions } from '../../prepare.schema.ts';
import { preparationContainerMemory } from '../scope.ts';
import type { parseContainerArguments } from '../containers/arguments.ts';
import { PreparationPodError } from './pods.schema.ts';
import { preparationPodHelperPath, preparationPodOutputLimit } from './helper.ts';
export { preparationPodHelperPath };

/**
 * Every Malm-built runtime image pins its `malm` user to the renamed Node user
 * asserted as `1000:1000` in `agents.Dockerfile`; `npm-package`,
 * `native-*`, `python-package` and the source recipes all derive from it.
 */
export const preparationPodIdentity = { uid: 1000, gid: 1000 } as const;

/** The coordinator pod passes the sealed compute image that holds the static run helper. */
export const preparationPodComputeImageEnvironment = 'MALM_PREPARATION_COMPUTE_IMAGE';

const preparationPodUidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const preparationPodNamePattern = /^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/u;

/**
 * The coordinator pod's own name and UID, projected into its environment by the
 * downward API. They become the run pod's owner so Kubernetes garbage-collects a
 * pod whose coordinator is gone.
 */
export const preparationPodOwner = (environment: NodeJS.ProcessEnv = process.env) => {
  const name = environment['MALM_RUNTIME_POD_NAME'],
    uid = environment['MALM_RUNTIME_POD_UID'];
  if (
    !name ||
    !uid ||
    name.length > 253 ||
    !preparationPodNamePattern.test(name) ||
    !preparationPodUidPattern.test(uid)
  ) {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      'Pod-mode preparation requires its coordinator pod name and UID from the downward API.',
    );
  }
  return { name, uid };
};

/** Known credential values; a run that carries one stays on the systemd path. */
const preparationPodSecretEnvironment = new Set(['MALM_MCP_AUTH_VALUE']);

/**
 * Refuse a run that would write a secret into its pod spec or journal. A bare
 * `--env NAME` takes its value from the caller's environment, whose provenance
 * cannot be told, so pod mode refuses it; an explicit `NAME=value` argument is
 * allowed unless the name is a known credential.
 */
export const assertPreparationPodEnvironment = (parsed: {
  environment: ReadonlyMap<string, string>;
  environmentSources: ReadonlyMap<string, 'argument' | 'environment'>;
}) => {
  for (const [name] of parsed.environment) {
    if (
      preparationPodSecretEnvironment.has(name) ||
      parsed.environmentSources.get(name) === 'environment'
    ) {
      throw new PreparationPodError(
        'PREPARATION_POD_SECRET_ENV_UNSUPPORTED',
        'A run with a secret-bearing environment value is not supported until FOUND-279’s follow-up decides how secrets reach run pods.',
      );
    }
  }
};

export const preparationPodOperationName = (
  preparation: Pick<PreparationOptions['owner'], 'execution_id' | 'owner_epoch'>,
  operation: string,
) => `malm-prep-${preparation.execution_id}-${String(preparation.owner_epoch)}-${operation}`;

/** One copy of the operator-facing image refusal, shared by the spec and the runner. */
export const preparationPodImageUnverified =
  'Pod-mode preparation needs a digest-pinned registry image that the cluster can pull.';

/**
 * A run pod may only run a digest-pinned registry reference: the cluster pulls
 * it, and nothing in the pod can inspect a local image ID. A local `sha256:` ID
 * can never be pulled, so it refuses here rather than failing at image pull.
 */
const preparationPodImage = (image: string) => {
  const [host, ...rest] = image.split('/');
  if (
    rest.length < 1 ||
    !host ||
    (host !== 'localhost' && !host.includes('.') && !host.includes(':')) ||
    !/@sha256:[a-f0-9]{64}$/u.test(image)
  ) {
    throw new PreparationPodError(
      'PREPARATION_POD_IMAGE_UNVERIFIED',
      preparationPodImageUnverified,
    );
  }
  return image;
};

/**
 * The coordinator receives the sealed compute image from the controller. It
 * holds `/usr/local/bin/malm-run-helper`, so the run pod's init container copies
 * the helper from a trusted image instead of from the image being run.
 */
export const preparationPodComputeImage = (environment: NodeJS.ProcessEnv = process.env) => {
  const image = environment[preparationPodComputeImageEnvironment]?.trim();
  if (!image) {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      `Pod-mode preparation requires ${preparationPodComputeImageEnvironment} from the controller.`,
    );
  }
  return preparationPodImage(image);
};

/**
 * A run pod never drops a network flag. `--network none` selects the deny-all
 * policy by label, and the parser admits no other value but the ordinary
 * `bridge`, which maps to the bounded networked policy.
 */
const preparationPodNetwork = (network: string): 'none' | 'networked' =>
  network === 'none' ? 'none' : 'networked';

/** A pod's deadline starts before scheduling and image pull, so it overruns the run's own bound. */
const preparationPodTimeoutMarginSeconds = 30;

const writablePaths = [
  { name: 'tmp', mountPath: '/tmp' },
  { name: 'home-malm', mountPath: '/home/malm' },
  { name: 'workspace', mountPath: '/workspace' },
  { name: 'logs-agent', mountPath: '/logs/agent' },
];

const containerSecurity = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ['ALL'] },
};

/**
 * Under `runAsNonRoot` the kubelet refuses an image whose `USER` is a name, so a
 * run pod always carries numeric IDs. A numeric `--user` is used as given (never
 * root); a missing `--user`, `malm` or `malm:malm` maps to the pinned identity;
 * any other name refuses before the pod exists.
 */
const userBounds = (user: string | undefined): { runAsUser: number; runAsGroup: number } => {
  const [name = 'malm', group] = (user ?? 'malm').split(':');
  if (!name || name === 'root' || name === '0' || group === 'root' || group === '0') {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      'Preparation pods run as non-root; a root user request cannot be admitted.',
    );
  }
  const numeric = (value: string) => /^[1-9][0-9]*$/u.test(value);
  let runAsUser: number;
  if (numeric(name)) {
    runAsUser = Number(name);
  } else if (name === 'malm') {
    runAsUser = preparationPodIdentity.uid;
  } else {
    throw new PreparationPodError(
      'PREPARATION_POD_USER_UNSUPPORTED',
      `Pod-mode preparation cannot resolve --user ${name}; use a numeric user or malm until FOUND-279’s follow-up.`,
    );
  }
  let runAsGroup: number;
  if (!group) {
    runAsGroup = preparationPodIdentity.gid;
  } else if (numeric(group)) {
    runAsGroup = Number(group);
  } else if (group === 'malm') {
    runAsGroup = preparationPodIdentity.gid;
  } else {
    throw new PreparationPodError(
      'PREPARATION_POD_USER_UNSUPPORTED',
      `Pod-mode preparation cannot resolve --user ${name}:${group}; use a numeric group or malm until FOUND-279’s follow-up.`,
    );
  }
  return { runAsUser, runAsGroup };
};

/**
 * One preparation `docker run` translated to its pod. Nothing is widened: the pod
 * keeps the container's bounded memory, CPU, private writable paths, read-only root,
 * dropped capabilities, no-new-privileges and its exact command, while every pod
 * also refuses a ServiceAccount token.
 *
 * The init container copies the static helper from the coordinator's sealed
 * compute image into an `emptyDir`; the main container runs `<helper> --cap
 * <maxBuffer> --env … -- <entrypoint>`, so stdout and stderr come back
 * separately, the cap is enforced while the command runs, and the helper keeps
 * the image's environment with the run's variables reaching only the child. An
 * explicit `--entrypoint` is the pod command and replaces the image's; with
 * none, the whole invocation and the run command stay in `args`, so the image's
 * own ENTRYPOINT still applies as Docker would leave it.
 */
export const preparationExecutionPod = (input: {
  preparation: PreparationOptions;
  namespace: string;
  owner: { name: string; uid: string };
  operation: string;
  create: string;
  maxBuffer: number;
  computeImage: string;
  parsed: ReturnType<typeof parseContainerArguments>;
}) => {
  const { preparation, parsed } = input;
  if (parsed.volume) {
    throw new PreparationPodError(
      'PREPARATION_POD_UNSUPPORTED',
      'A preparation pod cannot bind a host checkout yet; its shared preparation volume arrives with the coordinator pod.',
    );
  }
  if (!parsed.entrypoint && !parsed.command.length) {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      "Pod-mode preparation cannot resolve an image's own entrypoint without a Docker daemon; pass --entrypoint or a command.",
    );
  }
  if (input.maxBuffer > preparationPodOutputLimit) {
    throw new PreparationPodError(
      'PREPARATION_POD_OUTPUT_TOO_LARGE',
      `Pod-mode preparation can read at most ${String(preparationPodOutputLimit)} bytes of run output; the pod log is rotated above that bound.`,
    );
  }
  const image = preparationPodImage(parsed.image);
  const computeImage = preparationPodImage(input.computeImage);
  const network = preparationPodNetwork(parsed.network);
  const bounds = userBounds(parsed.user);
  const arch = parsed.platform?.split('/')[1];
  if (arch && arch !== 'amd64' && arch !== 'arm64') {
    throw new PreparationPodError(
      'PREPARATION_POD_INVALID',
      'Preparation pod platform is invalid.',
    );
  }
  const memory = Math.ceil(
    preparationContainerMemory(preparation.resources.memory_mib) / 1024 ** 2,
  );
  const metrics = {
    cpu: `${String(preparation.resources.cpu_millis)}m`,
    memory: `${String(memory)}Mi`,
    'ephemeral-storage': `${String(preparation.resources.disk_mib)}Mi`,
  };
  const helperMetrics = { cpu: '50m', memory: '64Mi', 'ephemeral-storage': '16Mi' };
  const helperMount = { name: 'helper', mountPath: '/helper' };
  // The helper inherits the image's environment, as Docker gives it to the
  // container, and overlays the run's environment for the child. The run's
  // environment travels as data and reaches only the child it spawns.
  const environment = Buffer.from(
    JSON.stringify(
      Object.fromEntries(
        [...parsed.environment].sort(([left], [right]) => left.localeCompare(right)),
      ),
    ),
  ).toString('base64');
  const invocation = [
    preparationPodHelperPath,
    '--cap',
    String(input.maxBuffer),
    '--env',
    environment,
    '--',
  ];
  // `--entrypoint` replaces the image's, so it is the pod command. Without it
  // the run command stays in args: the spec never sets `command`, so the image's
  // own ENTRYPOINT still applies. Malm's runtime recipes do not clear it; the
  // node base image's docker-entrypoint.sh is the ENTRYPOINT that runs `args`.
  const containerCommand = parsed.entrypoint
    ? {
        command: [...invocation, parsed.entrypoint],
        ...(parsed.command.length ? { args: parsed.command } : {}),
      }
    : { args: [...invocation, ...parsed.command] };
  const name = preparationPodOperationName(preparation.owner, input.operation);
  return toJsonValue({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      namespace: input.namespace,
      name,
      // The coordinator owns its run pods so Kubernetes garbage-collects one
      // whose coordinator is gone. Non-controller ownership needs no extra RBAC.
      ownerReferences: [
        {
          apiVersion: 'v1',
          kind: 'Pod',
          name: input.owner.name,
          uid: input.owner.uid,
          controller: false,
          blockOwnerDeletion: false,
        },
      ],
      labels: {
        'malm.io/preparation': 'run',
        'malm.io/preparation-intent': input.operation,
        'malm.io/preparation-network': network,
      },
      annotations: {
        'malm.io/preparation-owner': canonicalJson(toJsonValue(preparation)).hash,
        'malm.io/preparation-create': input.create,
      },
    },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: 'Never',
      terminationGracePeriodSeconds: 5,
      activeDeadlineSeconds:
        preparation.resources.timeout_seconds + preparationPodTimeoutMarginSeconds,
      ...(arch ? { nodeSelector: { 'kubernetes.io/arch': arch } } : {}),
      securityContext: {
        runAsNonRoot: true,
        fsGroup: bounds.runAsGroup,
        fsGroupChangePolicy: 'OnRootMismatch',
        seccompProfile: { type: 'RuntimeDefault' },
        ...bounds,
      },
      initContainers: [
        {
          name: 'helper',
          image: computeImage,
          command: ['/bin/cp', '/usr/local/bin/malm-run-helper', preparationPodHelperPath],
          resources: { requests: helperMetrics, limits: helperMetrics },
          securityContext: containerSecurity,
          volumeMounts: [helperMount],
        },
      ],
      containers: [
        {
          name: 'run',
          image,
          ...containerCommand,
          ...(parsed.workdir ? { workingDir: parsed.workdir } : {}),
          resources: { requests: metrics, limits: metrics },
          securityContext: containerSecurity,
          volumeMounts: [{ ...helperMount, readOnly: true }, ...writablePaths],
        },
      ],
      volumes: [
        { name: 'helper', emptyDir: { sizeLimit: '16Mi' } },
        ...writablePaths.map(({ name: volume }) => ({
          name: volume,
          emptyDir: { sizeLimit: '64Mi' },
        })),
      ],
    },
  }) satisfies JsonValue;
};
