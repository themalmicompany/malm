import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'vitest';
import { serverUp } from './lifecycle.ts';
import { buildModelGatewayConfig, modelConfigSecretName } from './model-gateway.ts';
import { helmImage, kubectlEntrypoint } from './images.ts';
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
  configuredValues,
  storedRevisionValues,
  controllerValues,
  source,
  seedState,
  seedKubeconfig,
  runningServer,
  gatewayRespond,
} from './model-gateway.fixture.ts';

useGatewayEnvironment();

const anyString: unknown = expect.any(String);

describe('model gateway without a key', () => {
  test('finishes up with no warning and no gateway values', async () => {
    const { calls, inputs, run } = runner(gatewayRespond());

    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    expect(result.warnings).toStrictEqual([]);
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

    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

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

    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    expect(result.warnings).toStrictEqual([]);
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
      serverUp({ source }, { run, portInUse: () => Promise.resolve(false) }),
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

    const result = await serverUp({ source }, { run, portInUse: () => Promise.resolve(false) });

    expect(result.warnings).toStrictEqual([]);
    expect(calls.filter((argv) => argv.includes(helmImage))).toStrictEqual([
      helmCommand(baseValues, { network: 'k3d-malm' }),
    ]);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      controller_id: controllerId,
    });
  });

  test('a no-key re-run keeps an enabled controller and its stored gateway routes', async () => {
    const controllerId = 'a0000000-0000-4000-8000-000000000030';
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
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

    await serverUp(
      { source },
      { run, imageTag: contentTag, portInUse: () => Promise.resolve(false) },
    );

    // The upgrade keeps the controller values; chart defaults would remove the trials Namespace.
    expect(
      calls.filter((argv) => argv.includes(helmImage) && argv.includes('upgrade')),
    ).toStrictEqual([
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(controllerId),
      }),
    ]);
    // The stored Secret is kept as is: no provider key was passed, so nothing replaces it.
    expect(calls.some((argv) => argv.includes(kubectlEntrypoint) && argv.includes('replace'))).toBe(
      false,
    );
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toMatchObject({
      status: 'ready',
      controller_id: controllerId,
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
    });
  });

  test("a re-run on a plan-only server keeps serving both plans' models, never for reviews", async () => {
    await seedKubeconfig();
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      controller_images: controllerImages,
      controller_id: 'a0000000-0000-4000-8000-000000000031',
      trial_apparmor: 'local-unavailable',
      model_gateway_address: clusterIp,
    });
    const respond = gatewayRespond({
      namespaceExists: true,
      secretExists: true,
      storedConfig: buildModelGatewayConfig({}),
    });
    const { calls, run } = runner((argv, calls) => {
      if (argv[0] === 'docker' && argv[1] === 'inspect' && argv[3] !== dockerIpFormat) {
        return runningServer(argv);
      }
      if (argv.includes('malm-chatgpt-plan') && argv.includes('get')) {
        return { stdout: '["gpt-5.5"]' };
      }
      return argv.includes('malm-claude-plan') && argv.includes('get')
        ? { stdout: 'secret/malm-claude-plan\n' }
        : respond(argv, calls);
    });

    await serverUp(
      { source },
      { run, imageTag: contentTag, portInUse: () => Promise.resolve(false) },
    );

    const upgrade = calls.find((argv) => argv.includes(helmImage) && argv.includes('upgrade'));
    expect(upgrade).toContain('api.executionModels=["claude-sonnet-5-5","gpt-5.5"]');
    expect(upgrade).toContain('api.reviewModels=[]');
  });
});
