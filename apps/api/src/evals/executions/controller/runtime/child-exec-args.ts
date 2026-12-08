import type { ExecutionControllerConfig } from '../config.schema.ts';
import { controllerKubectlArgs } from '../control.ts';
import type { ChildPod, PreparationPod } from './child-pod.ts';
import type { BoundedChildInput } from './child-input.ts';

const podExecArgs = (
  config: ExecutionControllerConfig,
  entry: BoundedChildInput['entry'],
  pod: { childPod: ChildPod | PreparationPod; preparationPod: boolean },
) => [
  ...controllerKubectlArgs(config),
  '-n',
  pod.childPod.namespace,
  'exec',
  '-i',
  'pod/' + pod.childPod.name,
  '-c',
  'runtime',
  '--',
  // The entry must not be the exec session's own process: when that
  // process reads stdin, kubectl cuts the stream short and still exits 0
  // (FOUND-324 proof). A waiting shell forks it and keeps the session.
  ...(pod.preparationPod
    ? [
        '/bin/sh',
        '-c',
        '[ "$MALM_RUNTIME_POD_UID" = "$1" ] || { echo "preparation pod UID mismatch" >&2; exit 126; }; shift; "$@"; exit $?',
        'sh',
        pod.childPod.uid,
      ]
    : ['/bin/sh', '-c', '"$@"; exit $?', 'sh']),
  '/usr/local/bin/node',
  '/opt/malm/eval/dist/' + entry,
];

const remoteExecArgs = (
  config: ExecutionControllerConfig,
  entry: BoundedChildInput['entry'],
  remote: { namespace: string; name: string },
) => [
  ...controllerKubectlArgs(config),
  '-n',
  remote.namespace,
  'exec',
  '-i',
  'pod/' + remote.name,
  '-c',
  'runtime',
  '--',
  '/bin/sh',
  '-c',
  '"$@"; exit $?',
  'sh',
  '/usr/local/bin/node',
  '/opt/malm/eval/dist/' + entry,
  '--compute-stdio',
];

/**
 * Every child runs in a pod: the runtime and its capture in their compute
 * placement, every other entry in its own child pod.
 */
export const childExecArgs = (
  config: ExecutionControllerConfig,
  entry: BoundedChildInput['entry'],
  target: {
    childPod: ChildPod | PreparationPod | undefined;
    preparationPod: boolean;
    remote: { namespace: string; name: string } | undefined;
  },
) => {
  const { childPod, remote } = target;
  if (childPod) {
    return podExecArgs(config, entry, { childPod, preparationPod: target.preparationPod });
  }
  if (remote) {
    return remoteExecArgs(config, entry, remote);
  }
  throw new Error(`${entry} has no pod route or compute placement.`);
};
