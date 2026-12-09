import { required, serverError } from '../server/failures.ts';
import {
  k3dTarget,
  ownershipLabel,
  ownershipValue,
  serverNamespace,
  trialNamespaceDefault,
} from '../server/lifecycle/names.ts';
import { kubectlContainer } from '../server/lifecycle/tools.ts';
import type { runProcess } from '../server/process.ts';

type Run = typeof runProcess;

/**
 * The server-side copy of the Claude plan token, in the release namespace only.
 * Trial pods never mount it; they get the per-execution Secret `eval execute` creates.
 */
export const claudePlanSecret = { name: 'malm-claude-plan', key: 'oauth-token' } as const;

/** A Claude plan runs Claude Code through these Anthropic models, with no provider key. */
export const claudePlanModels: readonly string[] = ['claude-sonnet-5-5'];

const queryHint = 'Check the cluster connection, then run the same command again.';

export const claudePlanSecretExists = async (run: Run): Promise<boolean> =>
  required(
    await run([
      ...kubectlContainer(serverNamespace, { target: k3dTarget() }),
      'get',
      'secret',
      claudePlanSecret.name,
      '--ignore-not-found',
      '--output',
      'name',
    ]),
    'AI_PROVIDER_SECRET_FAILED',
    'kubectl could not check the Claude plan Secret.',
    queryHint,
  ).stdout.trim() !== '';

/**
 * Write the token over stdin: `create`, then `replace` when it exists, never
 * `apply`, which would copy the token into the last-applied annotation. stderr is
 * dropped because a failed call may quote the manifest.
 */
export const writeClaudePlanSecret = async (run: Run, token: string) => {
  const manifest = `${JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: claudePlanSecret.name,
      namespace: serverNamespace,
      labels: { [ownershipLabel]: ownershipValue },
    },
    type: 'Opaque',
    data: { [claudePlanSecret.key]: Buffer.from(token, 'utf8').toString('base64') },
  })}\n`;
  const kubectl = kubectlContainer(serverNamespace, { stdin: true, target: k3dTarget() });
  const created = await run([...kubectl, 'create', '--filename', '-'], { input: manifest });
  if (created.code === 0) {
    return 'added' as const;
  }
  if (
    /AlreadyExists/u.test(created.stderr) &&
    (await run([...kubectl, 'replace', '--filename', '-'], { input: manifest })).code === 0
  ) {
    return 'replaced' as const;
  }
  throw serverError(
    'AI_PROVIDER_SECRET_FAILED',
    'The Claude plan Secret could not be saved on the local server.',
    'Check that the context may create and update Secrets in the malm namespace, then run the same command again.',
  );
};

export const deleteClaudePlanSecret = async (run: Run): Promise<boolean> => {
  const removed =
    required(
      await run([
        ...kubectlContainer(serverNamespace, { target: k3dTarget() }),
        'delete',
        'secret',
        claudePlanSecret.name,
        '--ignore-not-found',
        '--output',
        'name',
      ]),
      'AI_PROVIDER_SECRET_FAILED',
      'kubectl could not delete the Claude plan Secret.',
      queryHint,
    ).stdout.trim() !== '';
  // An analysis copies the token into a short-lived Secret of its own; none may outlive the plan.
  required(
    await run([
      ...kubectlContainer(trialNamespaceDefault, { target: k3dTarget() }),
      'delete',
      'secret',
      '--ignore-not-found',
      '--selector',
      'app.kubernetes.io/managed-by=malm-controller,malm.dev/analysis-id',
    ]),
    'AI_PROVIDER_SECRET_FAILED',
    "kubectl could not delete the analyses' copies of the Claude plan token.",
    queryHint,
  );
  return removed;
};
