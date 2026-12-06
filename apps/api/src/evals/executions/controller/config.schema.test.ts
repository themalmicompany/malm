import { expect, test } from 'vitest';
import { executionControllerConfigSchema } from './config.schema.ts';

const common = {
  CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
  CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
  CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
  CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
  CONTROLLER_PYTHON: '/usr/bin/python3',
  CONTROLLER_CHILD_HOME: '/private/home',
  CONTROLLER_KUBE_API_EGRESS: ['172.18.0.0/16:6443'],
  CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
  CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
  CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
  CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
  CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
  CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
  CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
  CONTROLLER_ADMISSION_ENABLED: '0',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'test',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'fixture-access-key',
  S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
};
const production = {
  ...common,
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_DATABASE_URL:
    'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm?sslmode=verify-full&sslrootcert=/var/lib/malm-controller/postgres-ca.crt',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
const rehearsal = {
  ...common,
  CONTROLLER_KUBECONFIG: '/private/kubeconfig',
  CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_REHEARSAL: '1',
  CONTROLLER_REHEARSAL_INPUTS: '/private/inputs',
  CONTROLLER_REHEARSAL_MODEL_URL: 'http://10.68.0.2:8080/',
  CONTROLLER_REHEARSAL_MODEL_KEY: 'fixture-model-password',
};
/** A `malm server up` local install: bundled database, no fleet, real model gateway. */
const localInstall = {
  ...common,
  CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
  CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
  CONTROLLER_LOCAL_INSTALL: '1',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
const pod = {
  ...common,
  CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
  CONTROLLER_DATABASE_URL:
    'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm?sslmode=verify-full&sslrootcert=/etc/malm-database/ca.crt',
  CONTROLLER_DATABASE_CA_PATH: '/etc/malm-database/ca.crt',
  CONTROLLER_NAMESPACE: 'malm-trials',
  CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
  CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
  CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
};
const unscopedPod = {
  ...pod,
  CONTROLLER_CHILD_TOKEN_FILE: undefined,
};

test('host mode parses unchanged with the default database CA', () => {
  expect(executionControllerConfigSchema.parse(production)).toStrictEqual({
    CONTROLLER_DATABASE_URL: production.CONTROLLER_DATABASE_URL,
    CONTROLLER_DATABASE_CA_PATH: '/var/lib/malm-controller/postgres-ca.crt',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_METRICS_PORT: 3115,
    CONTROLLER_TRIALS_PER_RUNTIME: 1,
    CONTROLLER_ADMISSION_ENABLED: '0',
    CONTROLLER_TRIAL_STAGING_CLEANUP: '0',
    LOCAL_PLAN_SECRETS: '0',
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
    CONTROLLER_PYTHON: '/usr/bin/python3',
    CONTROLLER_KUBECTL: '/usr/local/bin/kubectl',
    CONTROLLER_COMPUTE_POOL: 'trials',
    CONTROLLER_KUBECONFIG: '/private/kubeconfig',
    CONTROLLER_CHILD_KUBECONFIG: '/private/child-kubeconfig',
    CONTROLLER_KUBE_API_EGRESS: [{ cidr: '172.18.0.0/16', port: 6443 }],
    CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
    CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
    CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
    CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
    CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
    CONTROLLER_CHILD_HOME: '/private/home',
    CONTROLLER_REHEARSAL: '0',
    CONTROLLER_LOCAL_INSTALL: '0',
    CONTROLLER_TRIAL_APPARMOR: 'required',
    CONTROLLER_NAMESPACE: 'malm-trials',
    CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
    CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
    CONTROLLER_PREPARATION_BUILDER: 'malm-preparation-builder',
    CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
    CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
    CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
    S3_BUCKET: 'test',
  });
});

test('pod mode parses without kubeconfigs and with a mounted database CA', () => {
  expect(executionControllerConfigSchema.parse(pod)).toStrictEqual({
    CONTROLLER_DATABASE_URL: pod.CONTROLLER_DATABASE_URL,
    CONTROLLER_DATABASE_CA_PATH: '/etc/malm-database/ca.crt',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_METRICS_PORT: 3115,
    CONTROLLER_TRIALS_PER_RUNTIME: 1,
    CONTROLLER_ADMISSION_ENABLED: '0',
    CONTROLLER_TRIAL_STAGING_CLEANUP: '0',
    LOCAL_PLAN_SECRETS: '0',
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
    CONTROLLER_PYTHON: '/usr/bin/python3',
    CONTROLLER_KUBECTL: '/usr/local/bin/kubectl',
    CONTROLLER_COMPUTE_POOL: 'trials',
    CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
    CONTROLLER_KUBE_API_EGRESS: [{ cidr: '172.18.0.0/16', port: 6443 }],
    CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
    CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
    CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
    CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
    CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
    CONTROLLER_CHILD_HOME: '/private/home',
    CONTROLLER_REHEARSAL: '0',
    CONTROLLER_LOCAL_INSTALL: '0',
    CONTROLLER_TRIAL_APPARMOR: 'required',
    CONTROLLER_NAMESPACE: 'malm-trials',
    CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
    CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
    CONTROLLER_PREPARATION_BUILDER: 'malm-preparation-builder',
    CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
    CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
    CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
    S3_BUCKET: 'test',
  });
});

test('pod mode requires a child kubeconfig or a scoped token', () => {
  const parsed = executionControllerConfigSchema.safeParse(unscopedPod);
  if (parsed.success) {
    throw new Error('Pod mode accepted no child Kubernetes access.');
  }
  expect(parsed.error.issues).toStrictEqual([
    expect.objectContaining({
      code: 'custom',
      path: ['CONTROLLER_CHILD_KUBECONFIG'],
      message:
        'Set CONTROLLER_CHILD_KUBECONFIG on a host or CONTROLLER_CHILD_TOKEN_FILE for a pod-scoped child kubeconfig.',
    }),
  ]);
});

test('the state directory error names the setting and the socket bound', () => {
  const parsed = executionControllerConfigSchema.safeParse({
    ...production,
    CONTROLLER_STATE_DIRECTORY: '/var/lib/' + 'a'.repeat(80),
  });
  if (parsed.success) {
    throw new Error('The controller accepted a state path past the socket bound.');
  }
  expect(parsed.error.issues).toStrictEqual([
    expect.objectContaining({
      code: 'custom',
      path: ['CONTROLLER_STATE_DIRECTORY'],
      message:
        'CONTROLLER_STATE_DIRECTORY exceeds the 100-byte runtime Unix socket path bound; mount state at a shorter path.',
    }),
  ]);
});

test('trial AppArmor defaults to required in every configuration', () => {
  expect(executionControllerConfigSchema.parse(production).CONTROLLER_TRIAL_APPARMOR).toBe(
    'required',
  );
  expect(executionControllerConfigSchema.parse(rehearsal).CONTROLLER_TRIAL_APPARMOR).toBe(
    'required',
  );
});

test('production rejects the local AppArmor fallback', () => {
  const parsed = executionControllerConfigSchema.safeParse({
    ...production,
    CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
  });
  if (parsed.success) {
    throw new Error('Production accepted the local AppArmor fallback.');
  }
  expect(parsed.error.issues).toStrictEqual([
    expect.objectContaining({
      code: 'custom',
      path: ['CONTROLLER_TRIAL_APPARMOR'],
      message:
        'CONTROLLER_TRIAL_APPARMOR=local-unavailable requires CONTROLLER_REHEARSAL=1 or CONTROLLER_LOCAL_INSTALL=1; every other install must use required.',
    }),
  ]);
});

test('rehearsal accepts the local AppArmor fallback', () => {
  expect(
    executionControllerConfigSchema.parse({
      ...rehearsal,
      CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
    }).CONTROLLER_TRIAL_APPARMOR,
  ).toBe('local-unavailable');
});

test('a local install accepts the local AppArmor fallback without Cloud dependencies', () => {
  expect(
    executionControllerConfigSchema.parse({
      ...localInstall,
      CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
    }),
  ).toStrictEqual({
    CONTROLLER_DATABASE_URL: 'postgresql://malm_controller:fixture-db-password@127.0.0.1/malm',
    CONTROLLER_DATABASE_CA_PATH: '/var/lib/malm-controller/postgres-ca.crt',
    CONTROLLER_ID: '60000000-0000-4000-8000-000000000001',
    CONTROLLER_METRICS_PORT: 3115,
    CONTROLLER_TRIALS_PER_RUNTIME: 1,
    CONTROLLER_ADMISSION_ENABLED: '0',
    CONTROLLER_TRIAL_STAGING_CLEANUP: '0',
    LOCAL_PLAN_SECRETS: '0',
    CONTROLLER_STATE_DIRECTORY: '/var/lib/malm-controller',
    CONTROLLER_RUNTIME_DIRECTORY: '/opt/malm/evals',
    CONTROLLER_RUNTIME_SHA256: 'a'.repeat(64),
    CONTROLLER_PYTHON: '/usr/bin/python3',
    CONTROLLER_KUBECTL: '/usr/local/bin/kubectl',
    CONTROLLER_COMPUTE_POOL: 'trials',
    CONTROLLER_CHILD_TOKEN_FILE: '/var/run/secrets/malm-child/token',
    CONTROLLER_PREPARATION_NAMESPACE: 'malm-preparation',
    CONTROLLER_PREPARATION_COORDINATOR: 'malm-preparation-coordinator',
    CONTROLLER_PREPARATION_BUILDER: 'malm-preparation-builder',
    CONTROLLER_KUBE_API_EGRESS: [{ cidr: '172.18.0.0/16', port: 6443 }],
    CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
    CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
    CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
    CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
    CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
    CONTROLLER_CHILD_HOME: '/private/home',
    CONTROLLER_REHEARSAL: '0',
    CONTROLLER_LOCAL_INSTALL: '1',
    CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
    CONTROLLER_NAMESPACE: 'malm-trials',
    CONTROLLER_MODEL_BASE_URL: 'https://10.68.0.2:8443',
    CONTROLLER_MODEL_CA_FILE: '/private/model-ca.crt',
    CONTROLLER_PROTECTED_ADDRESSES: ['10.0.0.1'],
    S3_ENDPOINT: 'http://127.0.0.1:8333',
    S3_REGION: 'test',
    S3_ACCESS_KEY_ID: 'fixture-access-key',
    S3_SECRET_ACCESS_KEY: 'fixture-storage-password',
    S3_BUCKET: 'test',
  });
});

test('a local install is refused for each host-controller signal', () => {
  const cases: [Record<string, unknown>, string][] = [
    [
      { CONTROLLER_KUBECONFIG: '/private/kubeconfig' },
      'CONTROLLER_LOCAL_INSTALL=1 is refused with CONTROLLER_KUBECONFIG; a local install runs its controller in the cluster with its service account, not as a host controller.',
    ],
  ];
  for (const [signal, message] of cases) {
    const parsed = executionControllerConfigSchema.safeParse({
      ...localInstall,
      ...signal,
      CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
    });
    if (parsed.success) {
      throw new Error(
        `A local install accepted the Cloud signal ${Object.keys(signal).join(', ')}.`,
      );
    }
    expect(
      parsed.error.issues.filter((issue) => issue.path[0] === 'CONTROLLER_LOCAL_INSTALL'),
      message,
    ).toStrictEqual([{ code: 'custom', path: ['CONTROLLER_LOCAL_INSTALL'], message }]);
  }
});

test('a local install and rehearsal are different modes', () => {
  const parsed = executionControllerConfigSchema.safeParse({
    ...localInstall,
    ...rehearsal,
    CONTROLLER_TRIAL_APPARMOR: 'local-unavailable',
  });
  if (parsed.success) {
    throw new Error('The controller accepted rehearsal and a local install together.');
  }
  expect(parsed.error.issues).toContainEqual(
    expect.objectContaining({
      code: 'custom',
      path: ['CONTROLLER_LOCAL_INSTALL'],
      message:
        'CONTROLLER_LOCAL_INSTALL=1 and CONTROLLER_REHEARSAL=1 are different install modes; set only one.',
    }),
  );
});

test('a local install requires the private model gateway, protected addresses and a trial namespace', () => {
  for (const override of [
    { CONTROLLER_MODEL_BASE_URL: undefined, CONTROLLER_MODEL_CA_FILE: undefined },
    { CONTROLLER_PROTECTED_ADDRESSES: [] },
    { CONTROLLER_NAMESPACE: 'malm-rehearsal' },
  ]) {
    const parsed = executionControllerConfigSchema.safeParse({ ...localInstall, ...override });
    if (parsed.success) {
      throw new Error(`The local install accepted ${JSON.stringify(override)}.`);
    }
    expect(parsed.error.issues).toStrictEqual([
      {
        code: 'custom',
        path: [],
        message:
          'A local install requires the private TLS model gateway (CONTROLLER_MODEL_BASE_URL and CONTROLLER_MODEL_CA_FILE), CONTROLLER_PROTECTED_ADDRESSES and a trial namespace other than malm-rehearsal.',
      },
    ]);
  }
});

test('the controller requires the sealed compute image', () => {
  expect(
    executionControllerConfigSchema.safeParse({ ...rehearsal, CONTROLLER_COMPUTE_IMAGE: undefined })
      .success,
  ).toBe(false);
});

test('pod child mode requires its kube API egress destinations', () => {
  const parsed = executionControllerConfigSchema.safeParse({
    ...rehearsal,
    CONTROLLER_KUBE_API_EGRESS: [],
  });
  if (parsed.success) {
    throw new Error('Pod child mode accepted no kube API egress.');
  }
  expect(parsed.error.issues).toStrictEqual([
    expect.objectContaining({
      code: 'custom',
      path: ['CONTROLLER_KUBE_API_EGRESS'],
      message:
        'Pod child execution requires CONTROLLER_KUBE_API_EGRESS for its online kinds, as a CIDR and TCP port list (172.18.0.0/16:6443 on k3d).',
    }),
  ]);
});

test('kube API egress parses JSON into bounded CIDR and port destinations', () => {
  const config = executionControllerConfigSchema.parse({
    ...rehearsal,
    CONTROLLER_KUBE_API_EGRESS: '["172.18.0.0/16:6443","[fd00::/64]:6443"]',
  });
  expect(config.CONTROLLER_KUBE_API_EGRESS).toStrictEqual([
    { cidr: '172.18.0.0/16', port: 6443 },
    { cidr: 'fd00::/64', port: 6443 },
  ]);
});

test('kube API egress refuses anything but one CIDR and one TCP port', () => {
  for (const value of [
    '172.18.0.0/16',
    '172.18.0.0/16:0',
    '172.18.0.0/16:65536',
    '172.18.0.0:6443',
    'api.example:6443',
    '0.0.0.0/0:6443/x',
  ]) {
    const parsed = executionControllerConfigSchema.safeParse({
      ...rehearsal,
      CONTROLLER_KUBE_API_EGRESS: [value],
    });
    expect(parsed.success, value).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.message).toContain(
        'CONTROLLER_KUBE_API_EGRESS entries must pair a CIDR with a TCP port',
      );
    }
  }
});

test('a local install still requires the sealed compute image from its own registry', () => {
  const localPod = {
    ...localInstall,
  };
  const parsed = executionControllerConfigSchema.safeParse({
    ...localPod,
    CONTROLLER_COMPUTE_IMAGE: 'registry.example/malm/eval/compute@sha256:' + 'b'.repeat(64),
  });
  if (parsed.success) {
    throw new Error('A local install accepted a compute image outside its registry.');
  }
  expect(parsed.error.issues).toStrictEqual([
    expect.objectContaining({
      code: 'custom',
      path: ['CONTROLLER_COMPUTE_IMAGE'],
      message:
        'Outside rehearsal, CONTROLLER_COMPUTE_IMAGE must be the sealed compute image by digest from CONTROLLER_REGISTRY_ENDPOINT (<registry host>/malm/eval/compute@sha256:…).',
    }),
  ]);

  expect(
    executionControllerConfigSchema.parse({
      ...localPod,
      CONTROLLER_COMPUTE_IMAGE: 'malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64),
      CONTROLLER_REGISTRY_ENDPOINT: 'https://malm-registry:5000',
      CONTROLLER_REGISTRY_CA_FILE: '/private/registry/ca.crt',
      CONTROLLER_REGISTRY_CERT_FILE: '/private/registry/tls.crt',
      CONTROLLER_REGISTRY_KEY_FILE: '/private/registry/tls.key',
    }).CONTROLLER_COMPUTE_IMAGE,
  ).toBe('malm-registry:5000/malm/eval/compute@sha256:' + 'b'.repeat(64));
});
