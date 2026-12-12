/**
 * Kubernetes probes for one run: which sandboxes exist, whether a trial's
 * processes carry the real model key, and whether anything was left running.
 *
 * The key probe sends only a SHA-256 digest into the pod and reads back one
 * word, so the key value never enters the sandbox and is never printed.
 */
import { createHash } from 'node:crypto';

import { runProcess } from './malm.ts';
import { sleep } from './suite.ts';

/** The local server's own container, where the CLI's kubeconfig lives. */
const serverContainer = 'k3d-malm-server-0';
const trialsNamespace = 'malm-trials';
const sandboxSelector = 'malm-runtime';
export const trialSandboxSelector = 'malm-runtime=trial';
export const leftoverSandboxSelector = 'malm-runtime in (trial,reviewer)';

export const keyDigest = (key: string): string =>
  createHash('sha256').update(key, 'utf8').digest('hex');

const kubectl = async (cwd: string, args: readonly string[]) => {
  const outcome = await runProcess('docker', ['exec', serverContainer, 'kubectl', ...args], {
    cwd,
    environment: process.env,
    timeoutMs: 60_000,
  });
  if (outcome.code !== 0) {
    throw new Error(
      `Reading sandboxes failed (docker exec ${serverContainer} kubectl exited ${String(outcome.code)}). Check that the local server is up.`,
    );
  }
  return outcome.stdout.trim();
};

export const listSandboxes = async (
  cwd: string,
  selector: string = sandboxSelector,
): Promise<readonly string[]> => {
  const output = await kubectl(cwd, [
    'get',
    'pods',
    '-n',
    trialsNamespace,
    '-l',
    selector,
    '-o',
    'jsonpath={.items[*].metadata.name}',
  ]);
  return output.split(/\s+/u).filter((name) => name !== '');
};

export type KeyProbe =
  | { readonly kind: 'measured'; readonly found: boolean }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Hash every process environment value in one sandbox and report a match.
 * `sha256sum` ships with the trial runtime image; a missing tool is an error,
 * never a silent "absent".
 */
const probeScript = `set -f
digest=$1
command -v sha256sum >/dev/null 2>&1 || { echo no-sha256sum; exit 3; }
for env_file in /proc/[0-9]*/environ; do
  [ -r "$env_file" ] || continue
  for entry in $(tr '\\0' '\\n' < "$env_file" 2>/dev/null); do
    case "$entry" in
      *=*) value=\${entry#*=} ;;
      *) continue ;;
    esac
    if [ "$(printf '%s' "$value" | sha256sum | cut -d' ' -f1)" = "$digest" ]; then
      echo found
      exit 0
    fi
  done
done
echo clear`;

export const probeModelKey = async (
  cwd: string,
  pod: string,
  digest: string,
): Promise<KeyProbe> => {
  const outcome = await runProcess(
    'docker',
    [
      'exec',
      serverContainer,
      'kubectl',
      'exec',
      '-n',
      trialsNamespace,
      pod,
      '-c',
      'main',
      '--',
      'sh',
      '-c',
      probeScript,
      'malm-probe',
      digest,
    ],
    { cwd, environment: process.env, timeoutMs: 60_000 },
  );
  const answer = outcome.stdout.trim();
  if (outcome.code === 0 && (answer === 'found' || answer === 'clear')) {
    return { kind: 'measured', found: answer === 'found' };
  }
  const reason =
    answer === 'no-sha256sum' ? 'the sandbox has no sha256sum' : `exit ${String(outcome.code)}`;
  return { kind: 'error', message: `Could not inspect ${pod} (${reason}).` };
};

/** Wait until no trial or reviewer sandbox is left, then report the final count. */
export const waitForNoSandboxes = async (
  cwd: string,
  timeoutMs: number,
  intervalMs = 5_000,
): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  let names = await listSandboxes(cwd, leftoverSandboxSelector);
  while (names.length > 0 && Date.now() < deadline) {
    await sleep(intervalMs);
    names = await listSandboxes(cwd, leftoverSandboxSelector);
  }
  return names.length;
};
