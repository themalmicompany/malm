import { CliError } from '../errors.ts';
import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import type { signInAsAdmin } from './lifecycle/sign-in.ts';
import { modelKeyMissingWarning, serverUp } from './lifecycle.ts';
import { modelConfigSecretName, readProviderKeys } from './model-gateway.ts';
import { helmImage, kubectlImage } from './images.ts';
import { serverStatePath } from './state.ts';
import {
  useGatewayEnvironment,
  clusterIp,
  dockerIpFormat,
  registryId,
  contentTag,
  keylessControllerImages,
  controllerImages,
  runner,
  helmCommand,
  baseValues,
  source,
  seedState,
  seedKubeconfig,
  runningServer,
  gatewayRespond,
} from './model-gateway.fixture.ts';

const boundary = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock('../credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: () => Promise.resolve([]),
}));

useGatewayEnvironment();

const signIn = vi.fn<typeof signInAsAdmin>(() => Promise.resolve({ signed_in: true }));

const anyString: unknown = expect.any(String);

describe('model gateway without a key', () => {
  test('finishes up with one warning and no gateway values', async () => {
    const { calls, inputs, run } = runner(gatewayRespond());

    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    expect(result.warnings).toStrictEqual([modelKeyMissingWarning]);
    expect(result.warnings[0]).toContain('MODEL_KEY_MISSING');
    expect(result.warnings[0]).toContain('ANTHROPIC_API_KEY');
    expect(result.warnings[0]).toContain('OPENAI_API_KEY');
    expect(result.warnings[0]).toContain('malm server up');
    const helmCalls = calls.filter((argv) => argv.includes(helmImage));
    expect(helmCalls).toStrictEqual([helmCommand(baseValues, { network: 'k3d-malm' })]);
    expect(calls.some((argv) => argv.includes('modelGateway.enabled=true'))).toBe(false);
    // No key means no gateway Secret; the connection keys Secret is still written.
    expect(inputs.some((input) => input?.includes('gateway.json'))).toBe(false);
    expect(calls.some((argv) => argv.some((arg) => arg.startsWith('modelGateway.')))).toBe(false);
  });

  test('a no-key re-run clears a recorded gateway address', async () => {
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      model_gateway_address: clusterIp,
    });
    const { run } = runner(gatewayRespond({ namespaceExists: true, secretExists: true }));

    await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    // Nothing installs a gateway this run, so the stale address must not survive:
    // a later keyed run sees no recorded address and reissues the certificate.
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toStrictEqual({
      schema_version: 2,
      runtime: 'k3d',
      cluster: 'malm',
      registry: 'malm-registry',
      registry_created: true,
      registry_container_id: registryId,
      status: 'ready',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
      image_tag: contentTag,
      admin: {
        email: 'admin@malm.local',
        name: 'Malm Admin',
        org: anyString,
        slug: anyString,
      },

      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      pki_created: true,
      registry_secrets_created: true,
      controller_images: keylessControllerImages,
    });
  });

  test('a no-key re-run upgrades a live legacy install that never had the controller', async () => {
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      model_gateway_address: clusterIp,
    });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const { calls, run } = runner((argv, calls) =>
      argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls),
    );

    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    expect(result.warnings).toStrictEqual([modelKeyMissingWarning]);
    expect(calls.filter((argv) => argv.includes(helmImage))).toStrictEqual([
      helmCommand(baseValues, { network: 'k3d-malm' }),
    ]);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).not.toMatchObject({
      model_gateway_address: clusterIp,
    });
  });

  test('refuses a running cluster with no state record before any Helm call', async () => {
    const respond = gatewayRespond();
    const { calls, run } = runner((argv, calls) => {
      if (argv[0] !== 'docker' || argv[1] !== 'inspect') {
        return respond(argv, calls);
      }
      const absent = { code: 1, stderr: `No such container: ${argv.at(-1) ?? ''}` };
      if (argv[3]?.startsWith('{{.State.Status}}')) {
        return argv.at(-1) === 'k3d-malm-server-0' ? { code: 0, stdout: 'running\n' } : absent;
      }
      // The server container carries this CLI's ownership label.
      return argv.at(-1) === 'k3d-malm-server-0' ? { code: 0, stdout: 'malm-cli\n' } : absent;
    });

    await expect(
      serverUp(
        { source },
        { run, signIn, portInUse: () => Promise.resolve(false), stdinIsTty: false },
      ),
    ).rejects.toMatchObject({ code: 'SERVER_STATE_INVALID' });
    // A missing record never mints a fresh owner against an existing volume.
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
  });

  test('an id-only record does not block a keyless run on a reopened cluster', async () => {
    const controllerId = 'a0000000-0000-4000-8000-000000000031';
    await seedKubeconfig();
    // A keyless install after an out-of-band cluster recreate keeps the identity
    // but clears the activation marker, so this record has no live controller.
    await seedState({ controller_images: controllerImages, controller_id: controllerId });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const { calls, run } = runner((argv, calls) =>
      argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls),
    );

    const result = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    expect(result.warnings).toStrictEqual([modelKeyMissingWarning]);
    expect(calls.filter((argv) => argv.includes(helmImage))).toStrictEqual([
      helmCommand(baseValues, { network: 'k3d-malm' }),
    ]);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      controller_id: controllerId,
    });
  });

  test('refuses a no-key re-run while the controller is enabled, before any Helm call', async () => {
    const controllerId = 'a0000000-0000-4000-8000-000000000030';
    await seedState({
      controller_images: controllerImages,
      controller_id: controllerId,
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
    });
    const respond = gatewayRespond({ namespaceExists: true, secretExists: true });
    const { calls, run } = runner((argv, calls) =>
      argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat
        ? runningServer(argv)
        : respond(argv, calls),
    );

    const failure = await serverUp(
      { source },
      { run, signIn, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    if (!(failure instanceof CliError)) {
      throw failure;
    }
    expect({
      code: failure.code,
      message: failure.message,
      hint: failure.hint,
    }).toStrictEqual({
      code: 'CONTROLLER_RETRY_REQUIRES_MODEL_KEY',
      message:
        'The running local cluster already has the trial controller enabled, and no provider key is set.',
      hint: 'Export ANTHROPIC_API_KEY, OPENAI_API_KEY or DEEPSEEK_API_KEY (or enter one at the prompt), or pass --claude-plan to run on a Claude plan, then run malm server up again.',
    });
    // The refusal precedes every Helm call, so no upgrade can prune the trials
    // Namespace, and the recorded activation survives for the next keyed run.
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(calls.some((argv) => argv.includes(kubectlImage))).toBe(false);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      controller_id: controllerId,
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
    });
  });
});

describe('model gateway key prompt', () => {
  test('a cancelled prompt aborts up before anything is installed', async () => {
    const { calls, run } = runner(gatewayRespond());

    const failure = await serverUp(
      { source },
      {
        run,
        portInUse: () => Promise.resolve(false),
        stdinIsTty: true,
        providerPrompt: () => Promise.resolve({ cancelled: true }),
      },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'MODEL_KEY_CANCELLED', exitCode: 1 });
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(calls.some((argv) => argv.includes('-f'))).toBe(false);
  });

  test('--claude-plan skips only the Anthropic prompt and says why', async () => {
    const asked: string[] = [];
    const log = vi.fn();

    const keys = await readProviderKeys({
      env: {},
      stdinIsTty: true,
      claudePlan: true,
      log,
      prompt: (message) => {
        asked.push(message);
        return Promise.resolve({ value: 'typed' });
      },
    });

    expect(asked).toStrictEqual([
      'OpenAI API key (hidden; leave empty to skip)',
      'DeepSeek API key (hidden; leave empty to skip)',
    ]);
    expect(keys).toStrictEqual({ openai: 'typed', deepseek: 'typed' });
    expect(log.mock.calls).toStrictEqual([
      ['Skipping the Anthropic key prompt: the Claude plan covers Claude Code trials.'],
    ]);
  });

  test('without --claude-plan the Anthropic prompt is still asked', async () => {
    const asked: string[] = [];

    await readProviderKeys({
      env: {},
      stdinIsTty: true,
      prompt: (message) => {
        asked.push(message);
        return Promise.resolve({ value: '' });
      },
    });

    expect(asked[0]).toBe('Anthropic API key (hidden; leave empty to skip)');
    expect(asked).toHaveLength(3);
  });
});
