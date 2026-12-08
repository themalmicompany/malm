import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { serverUp } from './lifecycle.ts';
import {
  buildModelGatewayConfig,
  modelConfigSecretName,
  modelGatewayOrigin,
} from './model-gateway.ts';
import { modelConfigSchema } from '@malm/eval-contracts';
import { modelConfigManifestSchema } from './model-gateway.fixture.schema.ts';
import { helmImage, kubectlImage } from './images.ts';
import { readServerState, serverStatePath } from './state.ts';
import {
  useGatewayEnvironment,
  anthropicKey,
  openaiKey,
  deepseekKey,
  storedSigningKey,
  clusterIp,
  dockerIpFormat,
  registryId,
  contentTag,
  controllerImages,
  runner,
  helmCommand,
  baseValues,
  gatewayValues,
  configuredValues,
  storedRevisionValues,
  controllerValues,
  source,
  seedState,
  seedKubeconfig,
  runningServer,
  captureOutput,
  gatewayRespond,
  disabledApparmorWarning,
} from './model-gateway.fixture.ts';

useGatewayEnvironment();

const anyString: unknown = expect.any(String);

describe('model gateway secret', () => {
  test('writes the whole manifest on stdin, and the key appears only there', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    vi.stubEnv('OPENAI_API_KEY', openaiKey);
    vi.stubEnv('DEEPSEEK_API_KEY', deepseekKey);
    const { calls, inputs, run } = runner(gatewayRespond());
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(captureOutput(stdout));
    vi.spyOn(process.stderr, 'write').mockImplementation(captureOutput(stderr));

    const result = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    const createIndex = inputs.findIndex((input) => input !== undefined);
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(calls[createIndex]?.at(-3)).toBe('create');
    const manifest = modelConfigManifestSchema.parse(JSON.parse(inputs[createIndex] ?? '{}'));
    const { stringData, ...manifestFields } = manifest;
    expect(manifestFields).toStrictEqual({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: modelConfigSecretName,
        namespace: 'malm',
        labels: { 'malm.io/owner': 'malm-cli' },
      },
      type: 'Opaque',
    });
    expect(Object.keys(stringData)).toStrictEqual(['gateway.json']);
    const config = modelConfigSchema.parse(JSON.parse(manifest.stringData['gateway.json'] ?? '{}'));
    expect(config.providers).toStrictEqual([
      {
        provider: 'anthropic',
        operation: 'messages',
        providerUrl: 'https://api.anthropic.com/v1/messages',
        providerKey: anthropicKey,
        allowedModels: ['claude-sonnet-5-5'],
      },
      {
        provider: 'openai',
        operation: 'responses',
        providerUrl: 'https://api.openai.com/v1/responses',
        providerKey: openaiKey,
        allowedModels: ['gpt-5.5', 'gpt-5.6-sol'],
      },
      {
        provider: 'deepseek',
        operation: 'chat-completions',
        providerUrl: 'https://api.deepseek.com/v1/chat/completions',
        providerKey: deepseekKey,
        allowedModels: ['deepseek-flash', 'deepseek-v4-pro'],
      },
    ]);
    expect(config.signingKey.length).toBeGreaterThanOrEqual(32);

    // The fake keys and the generated signing key stay out of argv, the record,
    // the printed output and the result. Only the stdin manifest carries them.
    for (const secret of [anthropicKey, openaiKey, deepseekKey, config.signingKey]) {
      expect(JSON.stringify(calls)).not.toContain(secret);
      expect(await readFile(serverStatePath(), 'utf8')).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(stdout.join('')).not.toContain(secret);
      expect(stderr.join('')).not.toContain(secret);
    }
    const recorded = await readServerState();
    expect(recorded?.controller_id).toMatch(/^[a-f0-9-]{36}$/u);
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
      admin: {
        email: 'admin@malm.local',
        name: 'Malm Admin',
        org: anyString,
        slug: anyString,
      },
      image_tag: contentTag,
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
      model_gateway_address: clusterIp,
      pki_created: true,
      registry_secrets_created: true,
      controller_images: controllerImages,
      controller_id: recorded?.controller_id,
      trial_apparmor: 'local-unavailable',
      trial_apparmor_warning: disabledApparmorWarning,
    });
  });

  test('the gateway origin accepts only a private IPv4 address', () => {
    const accepted = [
      '10.0.0.1',
      ' 10.43.0.8\n',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '010.1.2.3',
    ];
    const refused = [
      '172.15.0.1',
      '172.32.0.1',
      '192.169.0.1',
      '11.0.0.1',
      '10.0.0',
      '10.0.0.1.2',
      '10.0.0.256',
      '10.0.0.-1',
      '10.0.0.1a',
      '1000.0.0.1',
      '',
      'fd00::1',
    ];
    expect(accepted.map(modelGatewayOrigin)).toStrictEqual(
      accepted.map((value) => `https://${value.trim()}:3110`),
    );
    for (const value of refused) {
      expect(() => modelGatewayOrigin(value)).toThrow(
        expect.objectContaining({ code: 'MODEL_GATEWAY_ADDRESS_INVALID' }),
      );
    }
  });

  test('a DeepSeek-only key pins one route to the DeepSeek origin and models', () => {
    const config = buildModelGatewayConfig({ deepseek: deepseekKey });
    expect(config.providers).toStrictEqual([
      {
        provider: 'deepseek',
        operation: 'chat-completions',
        providerUrl: 'https://api.deepseek.com/v1/chat/completions',
        providerKey: deepseekKey,
        allowedModels: ['deepseek-flash', 'deepseek-v4-pro'],
      },
    ]);
    expect(config.signingKey.length).toBeGreaterThanOrEqual(32);
  });

  test('a DeepSeek-only key installs the gateway with one route and no warning', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', deepseekKey);
    const { calls, inputs, run } = runner(gatewayRespond());

    const result = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    );

    expect(result.warnings).toStrictEqual([disabledApparmorWarning]);
    const createIndex = inputs.findIndex((input) => input !== undefined);
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(calls[createIndex]?.at(-3)).toBe('create');
    const manifest = modelConfigManifestSchema.parse(JSON.parse(inputs[createIndex] ?? '{}'));
    const config = modelConfigSchema.parse(JSON.parse(manifest.stringData['gateway.json'] ?? '{}'));
    expect(config.providers).toStrictEqual([
      {
        provider: 'deepseek',
        operation: 'chat-completions',
        providerUrl: 'https://api.deepseek.com/v1/chat/completions',
        providerKey: deepseekKey,
        allowedModels: ['deepseek-flash', 'deepseek-v4-pro'],
      },
    ]);
  });

  test('redacts a key echoed by a failing kubectl call', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const { run } = runner(gatewayRespond({ createFailure: `invalid: ${anthropicKey}` }));

    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'MODEL_CONFIG_WRITE_FAILED' });
    expect(JSON.stringify(failure)).not.toContain(anthropicKey);
    expect(JSON.stringify(failure)).toContain('[redacted]');
    // The failed create leaves no claim behind, so a later `down` cannot delete a
    // Secret this run never created.
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).toStrictEqual({
      schema_version: 2,
      runtime: 'k3d',
      cluster: 'malm',
      registry: 'malm-registry',
      registry_created: true,
      registry_container_id: registryId,
      status: 'in_progress',
      port: 3100,
      origin: 'http://127.0.0.1:3100',
      profile: 'local',
      admin: {
        email: 'admin@malm.local',
        name: 'Malm Admin',
        org: anyString,
        slug: anyString,
      },
      image_tag: contentTag,
      pki_created: true,
      controller_images: controllerImages,
    });
  });

  test('reuses a Secret this CLI recorded, so a re-run keeps its configuration', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
    });
    await seedKubeconfig();
    const { calls, inputs, run } = runner(
      gatewayRespond({ namespaceExists: true, secretExists: true }),
    );

    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false), stdinIsTty: false });

    // Only the connection keys Secret is written; the gateway Secret is reused.
    expect(inputs.some((input) => input?.includes('gateway.json'))).toBe(false);
    expect(calls.some((argv) => argv.includes('modelGateway.enabled=true'))).toBe(true);
    // A retry still names the config revision, so an interrupted run never leaves the gateway on stale routes.
    expect(
      calls
        .filter((argv) => argv.includes(helmImage))
        .every((argv) => storedRevisionValues.every((value) => argv.includes(value))),
    ).toBe(true);
  });

  test('a re-run with new provider keys updates the Secret, keeps its signing key and restarts the gateway', async () => {
    vi.stubEnv('OPENAI_API_KEY', openaiKey);
    vi.stubEnv('DEEPSEEK_API_KEY', deepseekKey);
    await seedState({
      model_config_secret: modelConfigSecretName,
      model_config_secret_created: true,
    });
    await seedKubeconfig();
    const { calls, inputs, run } = runner(
      gatewayRespond({ namespaceExists: true, secretExists: true }),
    );

    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false), stdinIsTty: false });

    const replaceIndex = calls.findIndex((argv) => argv.at(-3) === 'replace');
    const manifest = modelConfigManifestSchema.parse(JSON.parse(inputs[replaceIndex] ?? '{}'));
    const config = modelConfigSchema.parse(JSON.parse(manifest.stringData['gateway.json'] ?? '{}'));
    // The stored Anthropic route stays; the new keys add the Codex and OpenCode routes.
    expect({
      signingKey: config.signingKey,
      providers: config.providers.map(({ provider, operation, providerKey }) => ({
        provider,
        operation,
        providerKey,
      })),
    }).toStrictEqual({
      signingKey: storedSigningKey,
      providers: [
        { provider: 'anthropic', operation: 'messages', providerKey: anthropicKey },
        { provider: 'openai', operation: 'responses', providerKey: openaiKey },
        { provider: 'deepseek', operation: 'chat-completions', providerKey: deepseekKey },
      ],
    });
    // The pod template changes, so the gateway reloads the Secret it read at startup.
    const helmCalls = calls.filter((argv) => argv.includes(helmImage));
    expect(
      helmCalls.map((argv) =>
        argv.filter((value) =>
          value.startsWith('modelGateway.podAnnotations.malm\\.io/model-config-revision='),
        ),
      ),
    ).toStrictEqual([
      [
        expect.stringMatching(
          /^modelGateway\.podAnnotations\.malm\\\.io\/model-config-revision=[a-f0-9]{16}$/u,
        ),
      ],
      [
        expect.stringMatching(
          /^modelGateway\.podAnnotations\.malm\\\.io\/model-config-revision=[a-f0-9]{16}$/u,
        ),
      ],
    ]);
    // The API advertises the models the gateway can now serve.
    expect(JSON.stringify(helmCalls.at(-1))).toContain('gpt-5.5');
    expect(JSON.stringify(helmCalls.at(-1))).toContain('deepseek-flash');
    for (const secret of [openaiKey, deepseekKey]) {
      expect(JSON.stringify(calls)).not.toContain(secret);
    }
  });

  test('a re-run with the recorded address keeps the certificate and sends the same values', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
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

    await serverUp({ source }, { run, portInUse: () => Promise.resolve(false), stdinIsTty: false });

    expect(calls.some((argv) => argv.includes(kubectlImage) && argv.includes('delete'))).toBe(
      false,
    );
    // Both phases keep the gateway address before the first controller activation.
    const helmCalls = calls.filter((argv) => argv.includes(helmImage));
    const recorded = await readServerState();
    expect(helmCalls).toStrictEqual([
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        network: 'k3d-malm',
      }),
      helmCommand([...baseValues, ...configuredValues, ...storedRevisionValues], {
        phase: 'upgrade',
        network: 'k3d-malm',
        controller: controllerValues(recorded?.controller_id),
      }),
    ]);
  });

  test('refuses a TLS Secret labelled for another release and does not delete it', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const { calls, run } = runner(gatewayRespond({ tlsSecretOwned: false }));

    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'MODEL_GATEWAY_TLS_NOT_OWNED' });
    expect(calls.some((argv) => argv.includes(kubectlImage) && argv.includes('delete'))).toBe(
      false,
    );
    const helmCalls = calls.filter((argv) => argv.includes(helmImage));
    expect(helmCalls).toStrictEqual([
      helmCommand([...baseValues, ...gatewayValues], { network: 'k3d-malm' }),
    ]);
  });

  test('refuses a Secret this CLI did not create and installs nothing', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const { calls, run } = runner(gatewayRespond({ namespaceExists: true, secretExists: true }));

    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'MODEL_CONFIG_SECRET_EXISTS' });
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(calls.some((argv) => argv.includes('-f'))).toBe(false);
    expect(JSON.stringify(failure)).not.toContain(anthropicKey);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).not.toMatchObject({
      model_config_secret_created: true,
    });
  });

  test('refuses a Secret that appears before create and never claims it', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', anthropicKey);
    const { calls, run } = runner(
      gatewayRespond({
        createFailure:
          'Error from server (AlreadyExists): error when creating "STDIN": secrets "malm-model-config" already exists',
      }),
    );

    const failure = await serverUp(
      { source },
      { run, portInUse: () => Promise.resolve(false), stdinIsTty: false },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'MODEL_CONFIG_SECRET_EXISTS' });
    expect(calls.some((argv) => argv.includes(helmImage))).toBe(false);
    expect(JSON.stringify(failure)).not.toContain(anthropicKey);
    expect(JSON.parse(await readFile(serverStatePath(), 'utf8'))).not.toMatchObject({
      model_config_secret_created: true,
    });
  });
});
