import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  chart,
  child,
  findResource,
  helmAvailable,
  nameOf,
  namespaceOf,
  podSpecs,
  record,
  records,
  render,
} from './helm.fixture.ts';

describe.skipIf(!helmAvailable)('charts/malm: the preparation boundary', () => {
  test('renders no preparation objects while preparation pods are off', () => {
    const deterministic = ['--set', 'secrets.existingSecret=malm-credentials'];
    const defaults = render(undefined, deterministic);
    const explicitOff = render(undefined, [
      ...deterministic,
      '--set',
      'preparation.pods.enabled=false',
    ]);
    // The default render is byte-identical to the explicit-off render, and the
    // word preparation does not appear anywhere in today's documents. The
    // reviewer also checked it byte-for-byte against base 9d13b850.
    expect(explicitOff.text).toBe(defaults.text);
    expect(defaults.text).not.toContain('preparation');
    expect(defaults.text).not.toContain('malm-builder');
    expect(defaults.text).not.toContain('ValidatingAdmissionPolicy');
    expect(render().text).not.toContain('preparation');

    // No object in either preparation namespace, no admission policy and no
    // preparation component or network label.
    const preparationNamespaces = ['malm-preparation', 'malm-builder'];
    expect(
      defaults.docs.filter((doc) => preparationNamespaces.includes(namespaceOf(doc))),
    ).toStrictEqual([]);
    expect(
      defaults.docs.filter((doc) =>
        ['ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding'].includes(
          String(doc.kind),
        ),
      ),
    ).toStrictEqual([]);
    expect(
      defaults.docs.filter((doc) => {
        const labels = record(child(doc.metadata, 'labels'));
        const component = labels['app.kubernetes.io/component'];
        return (
          (typeof component === 'string' && component.startsWith('preparation-')) ||
          'malm.io/preparation-network' in labels
        );
      }),
    ).toStrictEqual([]);
  });

  test('gives the preparation coordinator only pod lifecycle and log reads', () => {
    const { docs } = render(join(chart, 'ci/preparation.yaml'));
    const namespace = 'malm-preparation';
    const account = findResource(docs, 'ServiceAccount', 'malm-preparation-coordinator', namespace);
    expect(account).toBeDefined();
    expect(child(account, 'automountServiceAccountToken')).toBe(false);
    expect(
      records(findResource(docs, 'Role', 'malm-preparation-coordinator', namespace)?.['rules']),
    ).toStrictEqual([
      { apiGroups: [''], resources: ['pods'], verbs: ['create', 'delete', 'get'] },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
    ]);
    const binding = findResource(docs, 'RoleBinding', 'malm-preparation-coordinator', namespace);
    expect(records(child(binding, 'subjects'))).toStrictEqual([
      { kind: 'ServiceAccount', name: 'malm-preparation-coordinator', namespace },
    ]);
    expect(record(child(binding, 'roleRef'))).toStrictEqual({
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'Role',
      name: 'malm-preparation-coordinator',
    });
  });

  test('scopes the controller preparation Role without touching the trials Role', () => {
    const controllerValues = join(chart, 'ci/controller.yaml');
    const withPreparation = render(controllerValues, ['-f', join(chart, 'ci/preparation.yaml')]);
    const namespace = 'malm-preparation';
    expect(
      records(
        findResource(withPreparation.docs, 'Role', 'malm-controller-preparation', namespace)?.[
          'rules'
        ],
      ),
    ).toStrictEqual([
      {
        apiGroups: [''],
        resources: ['pods'],
        verbs: ['create', 'delete', 'get', 'list', 'watch'],
      },
      { apiGroups: [''], resources: ['pods/exec'], verbs: ['create'] },
    ]);
    expect(
      records(
        child(
          findResource(
            withPreparation.docs,
            'RoleBinding',
            'malm-controller-preparation',
            namespace,
          ),
          'subjects',
        ),
      ),
    ).toStrictEqual([{ kind: 'ServiceAccount', name: 'malm-controller', namespace: 'default' }]);

    // The trial namespace Role is exactly what it renders without preparation.
    expect(
      findResource(withPreparation.docs, 'Role', 'malm-controller', 'malm-rehearsal'),
    ).toStrictEqual(
      findResource(render(controllerValues).docs, 'Role', 'malm-controller', 'malm-rehearsal'),
    );
  });

  test('grants no NetworkPolicy verbs in the preparation or builder namespace', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), [
      '-f',
      join(chart, 'ci/preparation.yaml'),
    ]);
    const preparation = 'malm-preparation';
    const builder = 'malm-builder';
    const rulesOf = (kind: string, name: string, namespace: string) =>
      records(findResource(docs, kind, name, namespace)?.['rules']);

    expect(rulesOf('Role', 'malm-controller-preparation', preparation)).toStrictEqual([
      {
        apiGroups: [''],
        resources: ['pods'],
        verbs: ['create', 'delete', 'get', 'list', 'watch'],
      },
      { apiGroups: [''], resources: ['pods/exec'], verbs: ['create'] },
    ]);
    expect(rulesOf('Role', 'malm-controller-preparation-builder', builder)).toStrictEqual([
      { apiGroups: [''], resources: ['pods'], verbs: ['create', 'delete', 'get'] },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
      { apiGroups: [''], resources: ['pods/exec'], verbs: ['create', 'get'] },
    ]);
    expect(rulesOf('Role', 'malm-preparation-coordinator', preparation)).toStrictEqual([
      { apiGroups: [''], resources: ['pods'], verbs: ['create', 'delete', 'get'] },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
    ]);

    // The builder daemon is reached only through controller exec over a private
    // Unix socket, so no preparation or builder Role names networkpolicies.
    const scopedRoles = [
      ...docs.filter(
        (doc) => doc.kind === 'Role' && [preparation, builder].includes(namespaceOf(doc)),
      ),
      ...docs.filter((doc) => doc.kind === 'ClusterRole'),
    ];
    expect(scopedRoles.length).toBeGreaterThan(0);
    const withNetworkPolicies = scopedRoles
      .filter((role) =>
        records(role['rules']).some((rule) =>
          (Array.isArray(rule['resources']) ? rule['resources'] : []).includes('networkpolicies'),
        ),
      )
      .map((role) => [nameOf(role), namespaceOf(role)]);
    expect(withNetworkPolicies).toStrictEqual([]);
  });

  test('keeps the preparation identity out of the trials namespace and cluster scope', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), [
      '-f',
      join(chart, 'ci/preparation.yaml'),
    ]);
    const coordinator = 'malm-preparation-coordinator';
    expect(
      docs
        .filter((doc) => JSON.stringify(doc).includes(coordinator))
        .map((doc) => String(doc.kind))
        .sort(),
    ).toStrictEqual([
      'Deployment',
      'NetworkPolicy',
      'Role',
      'RoleBinding',
      'ServiceAccount',
      'ValidatingAdmissionPolicy',
    ]);
    for (const pod of podSpecs(docs)) {
      expect(record(pod)['serviceAccountName']).not.toBe(coordinator);
    }
    expect(
      docs.filter(
        (doc) =>
          namespaceOf(doc) === 'malm-rehearsal' && JSON.stringify(doc).includes('preparation'),
      ),
    ).toStrictEqual([]);
  });

  test('renders the preparation network boundary from endpoint lists', () => {
    const { docs } = render(join(chart, 'ci/preparation.yaml'));
    const namespace = 'malm-preparation';
    const policy = (name: string) => findResource(docs, 'NetworkPolicy', name, namespace)?.spec;

    expect(policy('default-deny')).toStrictEqual({
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [],
    });
    expect(policy('malm-preparation-coordinator')).toStrictEqual({
      podSelector: { matchLabels: { 'app.kubernetes.io/component': 'preparation-coordinator' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [{ ipBlock: { cidr: '172.16.0.0/12' } }],
          ports: [{ protocol: 'TCP', port: 6443 }],
        },
        {
          to: [{ ipBlock: { cidr: '10.42.0.0/16' } }],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
      ],
    });
    expect(policy('malm-preparation-run-no-network')).toStrictEqual({
      podSelector: { matchLabels: { 'malm.io/preparation-network': 'none' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [],
    });
    expect(policy('malm-preparation-run-networked')).toStrictEqual({
      podSelector: { matchLabels: { 'malm.io/preparation-network': 'networked' } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
        {
          to: [
            {
              ipBlock: {
                cidr: '0.0.0.0/0',
                except: [
                  '0.0.0.0/8',
                  '10.0.0.0/8',
                  '100.64.0.0/10',
                  '127.0.0.0/8',
                  '169.254.0.0/16',
                  '172.16.0.0/12',
                  '192.168.0.0/16',
                  '198.18.0.0/15',
                  '224.0.0.0/4',
                  '240.0.0.0/4',
                ],
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 443 },
            { protocol: 'TCP', port: 80 },
          ],
        },
        {
          to: [{ ipBlock: { cidr: '10.42.0.0/16' } }],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
      ],
    });

    const preparationNamespace = findResource(docs, 'Namespace', 'malm-preparation');
    expect(preparationNamespace).toBeDefined();
    expect(child(preparationNamespace?.metadata, 'labels')).toMatchObject({
      'pod-security.kubernetes.io/enforce': 'restricted',
      'pod-security.kubernetes.io/enforce-version': 'v1.37',
    });

    const builderNamespace = 'malm-builder';
    const builderPolicy = (name: string) =>
      findResource(docs, 'NetworkPolicy', name, builderNamespace)?.spec;
    expect(builderPolicy('default-deny')).toStrictEqual({
      podSelector: {},
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [],
    });
    expect(builderPolicy('malm-preparation-builder')).toStrictEqual({
      podSelector: { matchLabels: { 'app.kubernetes.io/component': 'preparation-builder' } },
      policyTypes: ['Ingress', 'Egress'],
      // No ingress: the controller reaches the builder's daemon only through
      // the Kubernetes API (exec) over its private Unix socket.
      ingress: [],
      // Egress equals the networked run pods': public 443/80 except the private
      // ranges, plus DNS to the listed endpoints.
      egress: [
        {
          to: [
            {
              ipBlock: {
                cidr: '0.0.0.0/0',
                except: [
                  '0.0.0.0/8',
                  '10.0.0.0/8',
                  '100.64.0.0/10',
                  '127.0.0.0/8',
                  '169.254.0.0/16',
                  '172.16.0.0/12',
                  '192.168.0.0/16',
                  '198.18.0.0/15',
                  '224.0.0.0/4',
                  '240.0.0.0/4',
                ],
              },
            },
          ],
          ports: [
            { protocol: 'TCP', port: 443 },
            { protocol: 'TCP', port: 80 },
          ],
        },
        {
          to: [{ ipBlock: { cidr: '10.42.0.0/16' } }],
          ports: [
            { protocol: 'UDP', port: 53 },
            { protocol: 'TCP', port: 53 },
          ],
        },
      ],
    });

    // The builder egress is exactly the networked run pods' egress: no
    // credential-bearing range can be reached, and the link-local metadata
    // range stays excluded.
    expect(record(builderPolicy('malm-preparation-builder'))['egress']).toStrictEqual(
      record(policy('malm-preparation-run-networked'))['egress'],
    );

    // Neither namespace holds a registry Secret: the builder mounts no registry
    // credential, and the push certificate lives where the controller runs.
    expect(
      docs.filter(
        (doc) => doc.kind === 'Secret' && [namespace, builderNamespace].includes(namespaceOf(doc)),
      ),
    ).toStrictEqual([]);
    // Only the controller talks to the registry: nothing in either preparation
    // namespace names a registry Secret or ConfigMap.
    expect(
      docs.filter(
        (doc) =>
          [namespace, builderNamespace].includes(namespaceOf(doc)) &&
          JSON.stringify(doc).includes('malm-registry-'),
      ),
    ).toStrictEqual([]);
  });
});
