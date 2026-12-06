import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  chart,
  child,
  children,
  containers,
  findResource,
  helmAvailable,
  namespaceOf,
  record,
  records,
  render,
  templateSpec,
} from './helm.fixture.ts';
import type { Manifest } from './helm-manifest.schema.ts';

describe.skipIf(!helmAvailable)('charts/malm: the controller credentials and registry TLS', () => {
  test('renders the controller without a shared identity and with split token modes', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'));
    const deployment = findResource(docs, 'Deployment', 'malm-controller');
    expect(deployment).toBeDefined();
    expect(record(deployment?.spec)['replicas']).toBe(1);
    expect(record(record(deployment?.spec)['strategy'])).toStrictEqual({ type: 'Recreate' });

    const pod = templateSpec(deployment);
    expect(child(pod, 'automountServiceAccountToken')).toBe(false);
    const podContext = record(child(pod, 'securityContext'));
    expect(podContext).not.toHaveProperty('fsGroup');
    expect(podContext).not.toHaveProperty('runAsUser');
    expect(podContext).not.toHaveProperty('runAsGroup');
    expect(podContext).toMatchObject({ seccompProfile: { type: 'RuntimeDefault' } });

    const controller = children(pod, 'containers').find((entry) => entry.name === 'controller');
    expect(controller).toBeDefined();
    expect(controller?.securityContext).toMatchObject({
      runAsUser: 0,
      runAsGroup: 2000,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'], add: ['CHOWN'] },
    });

    const volumes = records(pod?.volumes);
    const volume = (name: string) => record(volumes.find((entry) => entry['name'] === name));
    const controllerToken = record(volume('controller-token')['projected']);
    expect(controllerToken['defaultMode']).toBe(0o400);
    const tokenSource = records(controllerToken['sources']).find(
      (source) => source['serviceAccountToken'] !== undefined,
    );
    expect(tokenSource).toMatchObject({
      serviceAccountToken: { path: 'token', expirationSeconds: 3600 },
    });
    const sources = records(controllerToken['sources']);
    expect(
      sources.some((source) => record(source['configMap'])['name'] === 'kube-root-ca.crt'),
    ).toBe(true);
    expect(
      sources.some((source) =>
        records(record(source['downwardAPI'])['items']).some(
          (item) =>
            item['path'] === 'namespace' &&
            record(item['fieldRef'])['fieldPath'] === 'metadata.namespace',
        ),
      ),
    ).toBe(true);
    expect(record(volume('child-token')['secret'])).toStrictEqual({
      secretName: 'malm-controller-child-token',
      defaultMode: 0o444,
    });

    const env = children(pod, 'containers').flatMap((entry) => children(entry, 'env'));
    const envNames = env.map((entry) => entry.name);
    const envValue = (name: string) => env.find((entry) => entry.name === name)?.['value'];
    expect(envNames).not.toContain('CONTROLLER_CHILD_RUNNER');
    expect(envValue('CONTROLLER_KUBE_API_EGRESS')).toBe('["172.16.0.0/12:6443"]');
    const ipv6 = render(join(chart, 'ci/controller.yaml'), [
      '--set-json',
      'controller.networkPolicy.apiServerEndpoints=[{"cidr":"fd00::/8","port":6443},{"cidr":"10.0.0.0/8","port":443}]',
    ]);
    const ipv6Egress = containers(ipv6.docs)
      .flatMap((container) => container.env ?? [])
      .find((entry) => entry.name === 'CONTROLLER_KUBE_API_EGRESS');
    // IPv6 CIDRs are bracketed so the controller's `cidr:port` parser can split them.
    expect(ipv6Egress?.value).toBe('["[fd00::/8]:6443","10.0.0.0/8:443"]');
    expect(envNames).not.toContain('CONTROLLER_KUBECONFIG');
    expect(envNames).not.toContain('CONTROLLER_CHILD_KUBECONFIG');
    expect(envValue('CONTROLLER_CHILD_TOKEN_FILE')).toBe('/var/run/secrets/malm-child/token');
    expect(envValue('CONTROLLER_DATABASE_CA_PATH')).toBe(
      '/var/lib/malm-controller/postgres-ca.crt',
    );
    expect(envValue('CONTROLLER_STATE_DIRECTORY')).toBe('/var/lib/malm');

    const mountPaths = (controller?.volumeMounts ?? []).map((mount) => mount.mountPath);
    for (const path of [
      '/var/lib/malm',
      '/var/run/secrets/kubernetes.io/serviceaccount',
      '/var/run/secrets/malm-child',
    ]) {
      expect(mountPaths).toContain(path);
    }

    const api = findResource(docs, 'Deployment', 'malm-api');
    const [apiContainer] = children(templateSpec(api), 'containers');
    expect(controller?.image).toBe('malm/controller:development');
    expect(controller?.image).not.toBe(apiContainer?.image);

    const namespace = findResource(docs, 'Namespace', 'malm-rehearsal');
    expect(child(namespace?.metadata, 'labels')).toMatchObject({
      'pod-security.kubernetes.io/enforce': 'restricted',
    });
    const deny = findResource(docs, 'NetworkPolicy', 'default-deny', 'malm-rehearsal');
    expect(deny?.spec).toMatchObject({
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [],
    });

    const controllerPolicy = findResource(docs, 'NetworkPolicy', 'malm-controller');
    const controllerEgress = records(record(controllerPolicy?.spec)['egress']);
    expect(controllerEgress).toContainEqual({
      to: [{ ipBlock: { cidr: '172.16.0.0/12' } }],
      ports: [{ protocol: 'TCP', port: 6443 }],
    });
    // Exec goes through the API server; no direct trial-namespace egress.
    expect(
      controllerEgress.some((rule) =>
        records(rule['to']).some(
          (peer) =>
            record(peer['namespaceSelector'])['matchLabels'] !== undefined &&
            record(record(peer['namespaceSelector'])['matchLabels'])[
              'kubernetes.io/metadata.name'
            ] === 'malm-rehearsal',
        ),
      ),
    ).toBe(false);

    // The chart renders no trial or child pod at all, and keeps every Secret
    // out of the trial namespace.
    const workloads = docs.filter(
      (doc) =>
        ['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod'].includes(
          String(doc.kind),
        ) && namespaceOf(doc) === 'malm-rehearsal',
    );
    expect(workloads).toStrictEqual([]);
    expect(
      docs.filter((doc) => doc.kind === 'Secret' && namespaceOf(doc) === 'malm-rehearsal'),
    ).toStrictEqual([]);

    const childAccount = findResource(docs, 'ServiceAccount', 'malm-child');
    expect(childAccount).toBeDefined();
    expect(namespaceOf(childAccount)).toBe('');
    expect(child(childAccount, 'automountServiceAccountToken')).toBe(false);
    // The token Secret and its annotated ServiceAccount share the release
    // namespace; the trial namespace only holds the child's RoleBinding.
    expect(findResource(docs, 'ServiceAccount', 'malm-child', 'malm-rehearsal')).toBeUndefined();
    const childRole = findResource(docs, 'Role', 'malm-child', 'malm-rehearsal');
    for (const rule of records(child(childRole, 'rules'))) {
      expect(Array.isArray(rule['resources']) ? rule['resources'].map(String) : []).not.toContain(
        'secrets',
      );
    }
    const childRoleBinding = findResource(docs, 'RoleBinding', 'malm-child', 'malm-rehearsal');
    expect(records(child(childRoleBinding, 'subjects'))).toStrictEqual([
      { kind: 'ServiceAccount', name: 'malm-child', namespace: 'default' },
    ]);
    const childClusterRoleBinding = findResource(docs, 'ClusterRoleBinding', 'malm-child');
    expect(records(child(childClusterRoleBinding, 'subjects'))).toStrictEqual([
      { kind: 'ServiceAccount', name: 'malm-child', namespace: 'default' },
    ]);

    const childToken = findResource(docs, 'Secret', 'malm-controller-child-token');
    expect(childToken?.type).toBe('kubernetes.io/service-account-token');
    const childTokenAnnotations = record(child(childToken?.metadata, 'annotations'));
    expect(childTokenAnnotations).toMatchObject({
      'kubernetes.io/service-account.name': 'malm-child',
    });
    // The Secret renders in the release namespace (no explicit namespace, like
    // the ServiceAccount it names). A token Secret outside its account's
    // namespace is never filled by the token controller.
    expect(namespaceOf(childToken)).toBe('');
    expect(
      findResource(
        docs,
        'ServiceAccount',
        String(childTokenAnnotations['kubernetes.io/service-account.name']),
        namespaceOf(childToken),
      ),
    ).toBeDefined();
  });

  test('orders controller credentials before the migrate hook on upgrade', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), ['--is-upgrade']);
    const credentials = findResource(docs, 'Secret', 'malm-controller-credentials');
    expect(credentials).toBeDefined();
    const credentialsAnnotations = record(child(credentials?.metadata, 'annotations'));
    expect(credentialsAnnotations).toMatchObject({
      'helm.sh/hook': 'pre-install,pre-upgrade',
      'helm.sh/hook-weight': '-20',
      'helm.sh/hook-delete-policy': 'before-hook-creation',
      'helm.sh/resource-policy': 'keep',
    });
    const stringData = record(credentials?.stringData);
    expect(stringData['controller-url']).toMatch(/^postgresql:\/\/malm_controller:/u);
    expect(stringData['controller-database-password']).toStrictEqual(expect.any(String));

    const migrate = findResource(docs, 'Job', 'malm-migrate-upgrade');
    const migrateAnnotations = record(child(migrate?.metadata, 'annotations'));
    expect(migrateAnnotations['helm.sh/hook']).toBe('pre-upgrade');
    expect(Number(migrateAnnotations['helm.sh/hook-weight'])).toBeGreaterThan(
      Number(credentialsAnnotations['helm.sh/hook-weight']),
    );

    // The controller and the role step read the hook Secret, not the release
    // credentials Secret that Helm applies after the hooks.
    const roleStep = containers([migrate].filter((doc): doc is Manifest => Boolean(doc))).find(
      (container) => container.name === 'runtime-roles',
    );
    const passwordRef = record(
      record(
        children(roleStep, 'env').find((entry) => entry.name === 'CONTROLLER_DB_PASSWORD')?.[
          'valueFrom'
        ],
      )['secretKeyRef'],
    );
    expect(passwordRef).toStrictEqual({
      name: 'malm-controller-credentials',
      key: 'controller-database-password',
    });

    const deployment = findResource(docs, 'Deployment', 'malm-controller');
    const [controller] = children(templateSpec(deployment), 'containers');
    const urlRef = record(
      record(
        children(controller, 'env').find((entry) => entry.name === 'CONTROLLER_DATABASE_URL')?.[
          'valueFrom'
        ],
      )['secretKeyRef'],
    );
    expect(urlRef).toStrictEqual({ name: 'malm-controller-credentials', key: 'controller-url' });
  });

  test('renders the controller registry mTLS configuration from two Secrets', () => {
    const settings = [
      'controller.registry.endpoint=https://registry.malm.internal:5000',
      'controller.registry.caSecret.name=malm-registry-ca',
      'controller.registry.clientSecret.name=malm-registry-push',
    ];
    const args = [
      ...settings.flatMap((setting) => ['--set', setting]),
      '--set-json',
      'controller.networkPolicy.registryEndpoints=[{"cidr":"10.42.0.0/16","port":443}]',
    ];
    const { docs } = render(join(chart, 'ci/controller.yaml'), args);
    const deployment = findResource(docs, 'Deployment', 'malm-controller');
    const pod = templateSpec(deployment);
    const podContainers = children(pod, 'containers');
    const controller = podContainers.find((entry) => entry.name === 'controller');
    expect(controller).toBeDefined();

    const registryEnv = children(controller, 'env').filter((entry) =>
      String(entry.name).startsWith('CONTROLLER_REGISTRY_'),
    );
    expect(registryEnv).toStrictEqual([
      {
        name: 'CONTROLLER_REGISTRY_ENDPOINT',
        value: 'https://registry.malm.internal:5000',
      },
      {
        name: 'CONTROLLER_REGISTRY_CA_FILE',
        value: '/var/lib/malm-controller-registry/registry-ca.crt',
      },
      {
        name: 'CONTROLLER_REGISTRY_CERT_FILE',
        value: '/var/lib/malm-controller-registry-client/registry.crt',
      },
      {
        name: 'CONTROLLER_REGISTRY_KEY_FILE',
        value: '/var/lib/malm-controller-registry-client/registry.key',
      },
    ]);

    expect(
      (controller?.volumeMounts ?? []).filter((mount) =>
        String(mount.name).startsWith('registry-'),
      ),
    ).toStrictEqual([
      { name: 'registry-ca', mountPath: '/var/lib/malm-controller-registry', readOnly: true },
      {
        name: 'registry-client',
        mountPath: '/var/lib/malm-controller-registry-client',
        readOnly: true,
      },
    ]);

    expect(
      records(pod?.volumes).filter((volume) => String(volume['name']).startsWith('registry-')),
    ).toStrictEqual([
      {
        name: 'registry-ca',
        secret: {
          secretName: 'malm-registry-ca',
          defaultMode: 0o400,
          items: [{ key: 'ca.crt', path: 'registry-ca.crt' }],
        },
      },
      {
        name: 'registry-client',
        secret: {
          secretName: 'malm-registry-push',
          defaultMode: 0o400,
          items: [
            { key: 'tls.crt', path: 'registry.crt' },
            { key: 'tls.key', path: 'registry.key' },
          ],
        },
      },
    ]);

    // The certificate paths belong to the controller container only; the
    // wait-for-database and prepare-state init containers never mount them.
    for (const other of [
      ...children(pod, 'initContainers'),
      ...podContainers.filter((entry) => entry.name !== 'controller'),
    ]) {
      expect(
        (other.volumeMounts ?? []).filter((mount) => String(mount.name).startsWith('registry-')),
      ).toStrictEqual([]);
    }

    // No object in the trial namespace references either Secret.
    for (const doc of docs.filter((entry) => namespaceOf(entry) === 'malm-rehearsal')) {
      expect(JSON.stringify(doc)).not.toMatch(/malm-registry-(?:ca|push)/u);
    }
  });

  test('renders no registry configuration when the values are unset', () => {
    const { docs, text } = render(join(chart, 'ci/controller.yaml'));
    const pod = templateSpec(findResource(docs, 'Deployment', 'malm-controller'));
    expect(
      containers(docs)
        .flatMap((container) => container.env ?? [])
        .map((entry) => entry.name)
        .filter((name) => String(name).startsWith('CONTROLLER_REGISTRY_')),
    ).toStrictEqual([]);
    expect(
      records(pod?.volumes).filter((volume) => String(volume['name']).startsWith('registry-')),
    ).toStrictEqual([]);
    expect(text).not.toContain('malm-controller-registry');
  });
});
