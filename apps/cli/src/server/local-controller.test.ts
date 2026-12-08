import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { CliError } from '../errors.ts';
import { detectTrialApparmor } from './apparmor.ts';
import {
  localControllerValues,
  modelKeyMissingWarning,
  preparationDnsCidrs,
} from './local-controller.ts';

const nodes = ['k3d-malm-server-0', 'k3d-malm-agent-0'] as const;
const source = fileURLToPath(new URL('../../../..', import.meta.url));
const enabledPath = '/sys/module/apparmor/parameters/enabled';
const profilesPath = '/sys/kernel/security/apparmor/profiles';
const trialProfile = 'malm-kubernetes-trial-v1 (enforce)\n';
const defaults = trialProfile + 'cri-containerd.apparmor.d (enforce)\n';
const loaded = defaults + 'malm-buildkit-userns-v1 (unconfined)\n';
const partial = 'malm-kubernetes-trial-v1-other (enforce)\n';
const missing = {
  code: 1,
  stdout: '',
  stderr: "cat: can't open '" + enabledPath + "': No such file or directory",
};
const unreadable = { code: 1, stdout: '', stderr: 'Permission denied' };
const success = (stdout: string) => ({ code: 0, stdout, stderr: '' });

const detect = (
  enabled: [ReturnType<typeof success>, ReturnType<typeof success>],
  profiles: [ReturnType<typeof success>, ReturnType<typeof success>] = [
    success(loaded),
    success(loaded),
  ],
  parsers = [success('AppArmor parser'), success('AppArmor parser')] as const,
) =>
  detectTrialApparmor(
    (argv) => {
      if (argv[1] === 'run' || argv[1] === 'build') {
        // A loader build, or a load that leaves the kernel state unchanged.
        return Promise.resolve(success(''));
      }
      const index = argv[2] === nodes[0] ? 0 : 1;
      if (argv[3] === '/sbin/apparmor_parser') {
        expect(argv).toStrictEqual([
          'docker',
          'exec',
          nodes[index],
          '/sbin/apparmor_parser',
          '--version',
        ]);
        return Promise.resolve(parsers[index]);
      }
      expect(argv.slice(0, 4)).toStrictEqual(['docker', 'exec', nodes[index], 'cat']);
      expect([enabledPath, profilesPath]).toContain(argv[4]);
      return Promise.resolve(argv[4] === enabledPath ? enabled[index] : profiles[index]);
    },
    nodes,
    source,
  );

const expectedError = (unverified: string) => ({
  code: 'APPARMOR_FALLBACK_REFUSED',
  message:
    'Could not verify enforcing malm-kubernetes-trial-v1 and cri-containerd.apparmor.d, loaded malm-buildkit-userns-v1 AppArmor profiles and a working parser on: ' +
    unverified +
    '.',
  hint: 'Nodes cannot change their image or kernel mounts after creation, so a cluster created with the stock k3s image (no AppArmor parser or host kernel mount) cannot load the profiles in place. If that is the cause, malm server down then malm server up recreates it, and deletes its database and stored files: back them up first. Otherwise check the node AppArmor status named above.',
});

const errorFields = (error: unknown) => {
  expect(error).toBeInstanceOf(CliError);
  if (!(error instanceof CliError)) {
    throw error;
  }
  return { code: error.code, message: error.message, hint: error.hint };
};

test('requires AppArmor when both nodes have the exact loaded profile', async () => {
  await expect(detect([success(' Y\n'), success('Y')])).resolves.toBe('required');
});

test.each([
  ['complain', 0],
  ['unknown', 1],
] as const)('refuses trial profile mode %s', async (mode, index) => {
  const profiles: [string, string] = [loaded, loaded];
  profiles[index] = `malm-kubernetes-trial-v1 (${mode})\n`;
  const result = await detect(
    [success('Y'), success('Y')],
    [success(profiles[0]), success(profiles[1])],
  ).catch(errorFields);
  expect(result).toStrictEqual(expectedError(nodes[index]));
});

test('refuses an enabled node without the enforcing default profile or parser', async () => {
  const enabled: [ReturnType<typeof success>, ReturnType<typeof success>] = [
    success('Y'),
    success('Y'),
  ];
  expect(
    await detect(enabled, [success(trialProfile), success(loaded)]).catch(errorFields),
  ).toStrictEqual(expectedError(nodes[0]));
  // The builder profile must be loaded as unconfined; enforce would confine BuildKit to nothing.
  expect(
    await detect(enabled, [
      success(loaded),
      success(defaults + 'malm-buildkit-userns-v1 (enforce)\n'),
    ]).catch(errorFields),
  ).toStrictEqual(expectedError(nodes[1]));
  expect(
    await detect(enabled, [success(defaults), success(loaded)]).catch(errorFields),
  ).toStrictEqual(expectedError(nodes[0]));
  expect(
    await detect(
      enabled,
      [success(loaded), success(loaded)],
      [success('parser'), unreadable],
    ).catch(errorFields),
  ).toStrictEqual(expectedError(nodes[1]));
});

test('allows fallback when both node results establish AppArmor is unavailable', async () => {
  await expect(detect([missing, missing])).resolves.toBe('local-unavailable');
  await expect(detect([success('N\n'), success('N')])).resolves.toBe('local-unavailable');
  await expect(detect([success('N'), missing])).resolves.toBe('local-unavailable');
});

test('refuses one missing profile and names the node and recovery commands', async () => {
  const result = await detect(
    [success('Y'), success('Y')],
    [success(loaded), success(partial)],
  ).catch(errorFields);
  expect(result).toStrictEqual(expectedError(nodes[1]));
});

test('refuses two missing profiles and names both nodes', async () => {
  const result = await detect([success('Y'), success('Y')], [success(''), unreadable]).catch(
    errorFields,
  );
  expect(result).toStrictEqual(expectedError(nodes.join(', ')));
});

test('refuses mixed, unreadable and garbage AppArmor status', async () => {
  for (const status of [
    success('N'),
    unreadable,
    success('Y\u0000'),
    { ...missing, stdout: 'N' },
  ]) {
    const result = await detect([success('Y'), status]).catch(errorFields);
    expect(result).toStrictEqual(expectedError(nodes[1]));
  }
  expect(await detect([unreadable, unreadable]).catch(errorFields)).toStrictEqual(
    expectedError(nodes.join(', ')),
  );
  expect(await detect([success('bad'), success('bad')]).catch(errorFields)).toStrictEqual(
    expectedError(nodes.join(', ')),
  );
  expect(await detect([success('N'), success('N\u0000')]).catch(errorFields)).toStrictEqual(
    expectedError(nodes.join(', ')),
  );
  expect(
    await detect([success('N'), { ...missing, stdout: 'N' }]).catch(errorFields),
  ).toStrictEqual(expectedError(nodes.join(', ')));
  expect(await detect([success('N'), { ...missing, code: 2 }]).catch(errorFields)).toStrictEqual(
    expectedError(nodes.join(', ')),
  );
  expect(
    await detect([success('Y'), { ...unreadable, stdout: 'Y' }]).catch(errorFields),
  ).toStrictEqual(expectedError(nodes[1]));
  expect(
    await detect(
      [success('Y'), success('Y')],
      [success(loaded), { ...unreadable, stdout: loaded }],
    ).catch(errorFields),
  ).toStrictEqual(expectedError(nodes[1]));
});

const ready = {
  images: {
    controller: 'k3d-malm-registry:5000/malm/controller@sha256:' + 'a'.repeat(64),
    compute: 'k3d-malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
    builder: 'k3d-malm-registry:5000/malm/preparation-builder@sha256:' + 'd'.repeat(64),
    runtime_sha256: 'c'.repeat(64),
  },
  gatewayAddress: '10.43.0.9',
  models: ['claude-sonnet-5-5'],
  reviewModels: ['claude-sonnet-5-5'],
  controller: {
    id: '51234567-0000-4000-8000-000000000001',
    apparmor: 'required',
    addresses: {
      server: '172.18.0.2',
      agent: '172.18.0.3',
      preparationAgent: '172.18.0.5',
      registry: '172.18.0.4',
      api: '10.43.0.8',
    },
  },
} as const;

test('leaves the controller off and warns when there is no model gateway', () => {
  expect(localControllerValues({ ...ready, gatewayAddress: undefined })).toStrictEqual({
    values: [],
    warning: modelKeyMissingWarning,
  });
});

test('leaves the controller off and warns when images are missing', () => {
  expect(localControllerValues({ ...ready, images: undefined })).toStrictEqual({
    values: [],
    warning:
      'Controller images are missing, so the trial controller stays off. Run malm server up to build and push them.',
  });
});

test('tells the API which models the gateway serves once the controller is on', () => {
  const { values } = localControllerValues({
    ...ready,
    models: ['claude-sonnet-5-5', 'gpt-5.5'],
    reviewModels: ['gpt-5.5'],
  });
  expect(values.slice(-4)).toStrictEqual([
    '--set-json',
    'api.executionModels=["claude-sonnet-5-5","gpt-5.5"]',
    '--set-json',
    'api.reviewModels=["gpt-5.5"]',
  ]);
});

test('pins the preparation builder image without enabling preparation pods', () => {
  const { values, warning } = localControllerValues(ready);
  expect(warning).toBeUndefined();
  const setValues = values.filter((_value, index) => index % 2 === 1);
  expect(setValues).toContain(`preparation.builder.image=${ready.images.builder}`);
  expect(setValues).not.toContain('preparation.pods.enabled=true');
});

test('activates preparation pods with the controller and validated local endpoints', () => {
  const { values, warning } = localControllerValues({
    ...ready,
    controller: {
      ...ready.controller,
      addresses: { ...ready.controller.addresses, preparationDns: ['10.42.1.2/32'] },
    },
  });
  expect(warning).toBeUndefined();
  expect(values.filter((value) => value.startsWith('preparation.'))).toStrictEqual([
    `preparation.builder.image=${ready.images.builder}`,
    'preparation.pods.enabled=true',
    'preparation.networkPolicy.apiServerEndpoints[0].cidr=172.18.0.2/32',
    'preparation.networkPolicy.apiServerEndpoints[0].port=6443',
    'preparation.networkPolicy.dnsEndpoints[0].cidr=10.42.1.2/32',
    'preparation.networkPolicy.dnsEndpoints[0].port=53',
  ]);
});

test('validates, deduplicates and sorts the ready IPv4 DNS backends', () => {
  expect(preparationDnsCidrs(0, '10.42.1.2 10.42.0.2 10.42.1.2\n')).toStrictEqual([
    '10.42.0.2/32',
    '10.42.1.2/32',
  ]);
  expect(() => preparationDnsCidrs(0, '')).toThrow(CliError);
  expect(() => preparationDnsCidrs(0, '0.0.0.0/0')).toThrow(CliError);
  expect(() => preparationDnsCidrs(0, 'fd00::/64')).toThrow(CliError);
  expect(() => preparationDnsCidrs(0, '10.42.0.0/33')).toThrow(CliError);
  expect(() => preparationDnsCidrs(1, '10.42.0.2')).toThrow(CliError);
});

test('leaves the controller off and warns without a detected AppArmor mode', () => {
  const pending = {
    images: ready.images,
    gatewayAddress: ready.gatewayAddress,
    models: ready.models,
    reviewModels: ready.reviewModels,
  };
  expect(localControllerValues(pending)).toStrictEqual({
    values: [],
    warning: 'AppArmor detection is unavailable, so the trial controller stays off.',
  });
});

const profileDirectory = 'infra/kubernetes/trials/';

/** Kernel stand-in: `apparmor_parser --replace` on stdin adds the named profile in its flagged mode. */
const kernel = (options: { failLoad?: boolean } = {}) => {
  const profiles = new Map<string, string>();
  const loads: string[] = [];
  const step = (argv: string[], runOptions: { input?: string } = {}) => {
    if (argv[1] === 'build') {
      loads.push('build');
      return success('');
    }
    if (argv[1] === 'run') {
      loads.push(argv.slice(1).join(' '));
      if (options.failLoad) {
        return { code: 1, stdout: '', stderr: 'permission denied' };
      }
      const input = runOptions.input ?? '';
      const name = /^profile (\S+)|^\s*(malm-kubernetes-trial-v1)\b/m.exec(input);
      profiles.set(
        name?.[1] ?? name?.[2] ?? 'unknown',
        input.includes('flags=(unconfined)') ? 'unconfined' : 'enforce',
      );
      return success('');
    }
    if (argv[4] === enabledPath) {
      return success('Y\n');
    }
    if (argv[4] === profilesPath) {
      return success([...profiles].map(([name, mode]) => `${name} (${mode})\n`).join(''));
    }
    return success('AppArmor parser');
  };
  const run = (argv: string[], runOptions: { input?: string } = {}) =>
    Promise.resolve(step(argv, runOptions));
  return { loads, profiles, run };
};

test('loads every profile on every node when none are loaded, then requires AppArmor', async () => {
  const host = kernel();
  await expect(detectTrialApparmor(host.run, nodes, source)).resolves.toBe('required');
  expect([...host.profiles].toSorted()).toStrictEqual([
    ['cri-containerd.apparmor.d', 'enforce'],
    ['malm-buildkit-userns-v1', 'unconfined'],
    ['malm-kubernetes-trial-v1', 'enforce'],
  ]);
  // The nodes share one kernel, so only the first node loads, after rebuilding the loader
  // image so a cluster from an older Malm gets the AppArmor 4 parser.
  const load =
    'run --rm -i --privileged --volume /sys/kernel/security:/sys/kernel/security --entrypoint /sbin/apparmor_parser malm-local/k3s:apparmor --skip-cache --replace';
  expect(host.loads).toStrictEqual(['build', load, load, load]);
});

test('rerun with the profiles already enforcing loads nothing', async () => {
  const host = kernel();
  await detectTrialApparmor(host.run, nodes, source);
  host.loads.length = 0;
  await expect(detectTrialApparmor(host.run, nodes, source)).resolves.toBe('required');
  expect(host.loads).toStrictEqual([]);
});

test('reports a parser load failure with its own code', async () => {
  const host = kernel({ failLoad: true });
  await expect(detectTrialApparmor(host.run, nodes, source)).rejects.toMatchObject({
    code: 'APPARMOR_LOAD_FAILED',
  });
});

test('loads the shipped profile files, not placeholders', async () => {
  const host = kernel();
  const inputs: string[] = [];
  await detectTrialApparmor(
    (argv, options) => {
      if (argv[1] === 'run' && options?.input) {
        inputs.push(options.input);
      }
      return host.run(argv, options);
    },
    [nodes[0]],
    source,
  );
  expect(inputs).toStrictEqual([
    await readFile(source + '/' + profileDirectory + 'malm-kubernetes-trial-v1', 'utf8'),
    await readFile(source + '/' + profileDirectory + 'cri-containerd.apparmor.d', 'utf8'),
    await readFile(source + '/' + profileDirectory + 'malm-buildkit-userns-v1', 'utf8'),
  ]);
});
