import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  chart,
  child,
  children,
  findResource,
  helmAvailable,
  nameOf,
  namespaceOf,
  record,
  records,
  render,
  templateSpec,
} from './helm.fixture.ts';

describe.skipIf(!helmAvailable)('charts/malm: the builder namespace and admission policies', () => {
  test('isolates the builder namespace with its own account and controller Role', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), [
      '-f',
      join(chart, 'ci/preparation.yaml'),
    ]);
    const builderNamespace = 'malm-builder';
    const controller = 'malm-controller';

    const builderNamespaceObject = findResource(docs, 'Namespace', builderNamespace);
    expect(builderNamespaceObject).toBeDefined();
    expect(child(builderNamespaceObject?.metadata, 'labels')).toMatchObject({
      // Rootless BuildKit needs seccomp and AppArmor Unconfined, so baseline and
      // restricted are impossible; admission pins the image and account instead.
      'pod-security.kubernetes.io/enforce': 'privileged',
      'pod-security.kubernetes.io/enforce-version': 'v1.37',
    });

    const account = findResource(
      docs,
      'ServiceAccount',
      'malm-preparation-builder',
      builderNamespace,
    );
    expect(account).toBeDefined();
    expect(child(account, 'automountServiceAccountToken')).toBe(false);

    expect(
      records(
        findResource(docs, 'Role', 'malm-controller-preparation-builder', builderNamespace)?.[
          'rules'
        ],
      ),
    ).toStrictEqual([
      { apiGroups: [''], resources: ['pods'], verbs: ['create', 'delete', 'get'] },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
      { apiGroups: [''], resources: ['pods/exec'], verbs: ['create', 'get'] },
    ]);
    expect(
      records(
        child(
          findResource(
            docs,
            'RoleBinding',
            'malm-controller-preparation-builder',
            builderNamespace,
          ),
          'subjects',
        ),
      ),
    ).toStrictEqual([{ kind: 'ServiceAccount', name: controller, namespace: 'default' }]);

    // The coordinator gets nothing there: no account, no binding, no Role.
    const coordinator = 'malm-preparation-coordinator';
    expect(findResource(docs, 'ServiceAccount', coordinator, builderNamespace)).toBeUndefined();
    for (const binding of docs.filter(
      (doc) => doc.kind === 'RoleBinding' && namespaceOf(doc) === builderNamespace,
    )) {
      expect(JSON.stringify(child(binding, 'subjects'))).not.toContain(coordinator);
    }
    expect(
      docs.filter(
        (doc) =>
          doc.kind === 'Role' &&
          namespaceOf(doc) === builderNamespace &&
          nameOf(doc) === coordinator,
      ),
    ).toStrictEqual([]);
  });

  test('denies preparation and builder pods that break the static boundaries', () => {
    const { docs } = render(join(chart, 'ci/preparation.yaml'), ['--namespace', 'controller-test']);
    const policies = (name: string) => findResource(docs, 'ValidatingAdmissionPolicy', name)?.spec;
    const bindings = (name: string) =>
      findResource(docs, 'ValidatingAdmissionPolicyBinding', name)?.spec;

    expect(policies('malm-preparation-pods')).toStrictEqual({
      failurePolicy: 'Fail',
      matchConstraints: {
        resourceRules: [
          {
            apiGroups: [''],
            apiVersions: ['v1'],
            operations: ['CREATE', 'UPDATE'],
            resources: ['pods'],
          },
          {
            apiGroups: [''],
            apiVersions: ['v1'],
            operations: ['UPDATE'],
            resources: ['pods/ephemeralcontainers'],
          },
        ],
      },
      variables: [
        {
          name: 'containers',
          expression:
            'object.spec.containers + (has(object.spec.initContainers) ? object.spec.initContainers : []) + (has(object.spec.ephemeralContainers) ? object.spec.ephemeralContainers : [])',
        },
      ],
      validations: [
        {
          expression:
            '!(has(object.spec.volumes) && object.spec.volumes.exists(v, has(v.secret) || has(v.csi) || (has(v.projected) && has(v.projected.sources) && v.projected.sources.exists(s, has(s.secret)))))',
          message:
            'Preparation pods must not mount Secret or CSI volumes, or projected Secret sources.',
        },
        {
          expression:
            'variables.containers.all(c, (!has(c.envFrom) || !c.envFrom.exists(e, has(e.secretRef))) && (!has(c.env) || !c.env.exists(e, has(e.valueFrom) && has(e.valueFrom.secretKeyRef))))',
          message:
            'Preparation pods must not read Secrets through envFrom[].secretRef or env[].valueFrom.secretKeyRef.',
        },
        {
          // The API server defaults an unset serviceAccountName to "default".
          expression:
            "!has(object.spec.serviceAccountName) || object.spec.serviceAccountName == '' || object.spec.serviceAccountName == 'default' || object.spec.serviceAccountName == 'malm-preparation-coordinator'",
          message:
            'Preparation pods may run only as the preparation coordinator ServiceAccount or the default ServiceAccount.',
        },
        {
          // Default-account run pods must explicitly disable the token.
          expression:
            "(has(object.spec.serviceAccountName) && object.spec.serviceAccountName == 'malm-preparation-coordinator') || (has(object.spec.automountServiceAccountToken) && object.spec.automountServiceAccountToken == false)",
          message:
            'Preparation pods that use the default ServiceAccount must set automountServiceAccountToken: false.',
        },
        {
          expression:
            "!has(object.metadata.labels) || !('app.kubernetes.io/component' in object.metadata.labels) || object.metadata.labels['app.kubernetes.io/component'] != 'preparation-coordinator' || object.spec.serviceAccountName == 'malm-preparation-coordinator'",
          message:
            'A pod labelled preparation-coordinator must run as the preparation coordinator ServiceAccount.',
        },
        {
          expression:
            "!has(object.spec.serviceAccountName) || object.spec.serviceAccountName != 'malm-preparation-coordinator' || (has(object.metadata.labels) && 'app.kubernetes.io/component' in object.metadata.labels && object.metadata.labels['app.kubernetes.io/component'] == 'preparation-coordinator')",
          message:
            'The preparation coordinator ServiceAccount may run only a pod labelled preparation-coordinator.',
        },
        {
          expression:
            "request.userInfo.username == 'system:serviceaccount:controller-test:malm-controller' || ( (!has(object.spec.serviceAccountName) || object.spec.serviceAccountName != 'malm-preparation-coordinator') && (!has(object.metadata.labels) || ( !('malm.io/preparation-id' in object.metadata.labels) && (!('app.kubernetes.io/component' in object.metadata.labels) || object.metadata.labels['app.kubernetes.io/component'] != 'preparation-coordinator') )) )",
          message:
            'Only the controller ServiceAccount may set a preparation coordinator identity or preparation ID.',
        },
        {
          expression:
            "!has(object.metadata.labels) || !('malm.io/preparation-network' in object.metadata.labels) || !has(object.spec.serviceAccountName) || object.spec.serviceAccountName != 'malm-preparation-coordinator'",
          message:
            'A run pod labelled malm.io/preparation-network must not run as the preparation coordinator ServiceAccount.',
        },
      ],
    });
    expect(bindings('malm-preparation-pods')).toStrictEqual({
      policyName: 'malm-preparation-pods',
      validationActions: ['Deny'],
      matchResources: {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'malm-preparation' } },
      },
    });

    const image = 'malm/preparation-builder@sha256:' + '0'.repeat(64);
    expect(policies('malm-preparation-builder-pods')).toStrictEqual({
      failurePolicy: 'Fail',
      matchConstraints: {
        resourceRules: [
          {
            apiGroups: [''],
            apiVersions: ['v1'],
            operations: ['CREATE', 'UPDATE'],
            resources: ['pods'],
          },
          {
            apiGroups: [''],
            apiVersions: ['v1'],
            operations: ['UPDATE'],
            resources: ['pods/ephemeralcontainers'],
          },
        ],
      },
      // Containers, init containers and ephemeral containers share one
      // predicate; the pod-level runAs values resolve once and a container
      // override wins in each check.
      variables: [
        {
          name: 'containers',
          expression:
            'object.spec.containers + (has(object.spec.initContainers) ? object.spec.initContainers : []) + (has(object.spec.ephemeralContainers) ? object.spec.ephemeralContainers : [])',
        },
        {
          name: 'builderImages',
          expression: `["${image}"]`,
        },
        {
          name: 'podRunAsNonRoot',
          expression:
            'has(object.spec.securityContext) && has(object.spec.securityContext.runAsNonRoot) ? object.spec.securityContext.runAsNonRoot : false',
        },
        {
          name: 'podRunAsUser',
          expression:
            'has(object.spec.securityContext) && has(object.spec.securityContext.runAsUser) ? object.spec.securityContext.runAsUser : 0',
        },
      ],
      validations: [
        {
          expression: "object.spec.serviceAccountName == 'malm-preparation-builder'",
          message: 'Builder pods must run as the preparation builder ServiceAccount.',
        },
        {
          expression:
            'has(object.spec.automountServiceAccountToken) && object.spec.automountServiceAccountToken == false',
          message: 'Builder pods must set automountServiceAccountToken: false.',
        },
        {
          expression: 'variables.containers.all(c, c.image in variables.builderImages)',
          message: 'Builder pods must run only the pinned image preparation.builder.image.',
        },
        {
          expression:
            'variables.containers.all(c, !(has(c.securityContext) && has(c.securityContext.privileged) && c.securityContext.privileged))',
          message: 'Builder pods must not set privileged: true.',
        },
        {
          expression:
            'variables.containers.all(c, !has(c.securityContext) || !has(c.securityContext.capabilities) || !has(c.securityContext.capabilities.add) || size(c.securityContext.capabilities.add) == 0)',
          message: 'Builder pods must not add capabilities.',
        },
        {
          expression:
            "variables.containers.all(c, !has(c.securityContext) || !has(c.securityContext.procMount) || c.securityContext.procMount == 'Default')",
          message: 'Builder pods must not use an unmasked procMount.',
        },
        {
          expression:
            '(!has(object.spec.hostNetwork) || object.spec.hostNetwork == false) && (!has(object.spec.hostPID) || object.spec.hostPID == false) && (!has(object.spec.hostIPC) || object.spec.hostIPC == false)',
          message: 'Builder pods must not use the host network, PID or IPC namespaces.',
        },
        {
          expression:
            'variables.containers.all(c, !has(c.ports) || c.ports.all(p, !has(p.hostPort) || p.hostPort == 0))',
          message: 'Builder pods must not bind a hostPort.',
        },
        {
          expression:
            '!has(object.spec.volumes) || object.spec.volumes.all(v, has(v.emptyDir) || has(v.configMap))',
          message: 'Builder pods may mount only emptyDir or configMap volumes.',
        },
        {
          expression:
            '!has(object.spec.securityContext) || ((!has(object.spec.securityContext.sysctls) || size(object.spec.securityContext.sysctls) == 0) && !has(object.spec.securityContext.seLinuxOptions) && !has(object.spec.securityContext.windowsOptions))',
          message:
            'Builder pods must not set securityContext.sysctls, seLinuxOptions or windowsOptions.',
        },
        {
          expression:
            'variables.containers.all(c, !has(c.securityContext) || (!has(c.securityContext.seLinuxOptions) && !has(c.securityContext.windowsOptions)))',
          message: 'Builder containers must not set seLinuxOptions or windowsOptions.',
        },
        {
          expression:
            'variables.containers.all(c, (has(c.securityContext) && has(c.securityContext.runAsNonRoot) ? c.securityContext.runAsNonRoot : variables.podRunAsNonRoot) == true)',
          message: 'Builder containers must run with runAsNonRoot: true (pod or container level).',
        },
        {
          expression:
            'variables.containers.all(c, (has(c.securityContext) && has(c.securityContext.runAsUser) ? c.securityContext.runAsUser : variables.podRunAsUser) == 1000)',
          message: 'Builder containers must run as uid 1000 (pod or container level).',
        },
        {
          expression:
            '!has(object.spec.securityContext) || !has(object.spec.securityContext.runAsGroup) || object.spec.securityContext.runAsGroup == 1000',
          message: 'Builder pods must use runAsGroup 1000 when set (pod level).',
        },
        {
          expression:
            'variables.containers.all(c, !has(c.securityContext) || !has(c.securityContext.runAsGroup) || c.securityContext.runAsGroup == 1000)',
          message: 'Builder containers must use runAsGroup 1000 when set.',
        },
      ],
    });
    expect(bindings('malm-preparation-builder-pods')).toStrictEqual({
      policyName: 'malm-preparation-builder-pods',
      validationActions: ['Deny'],
      matchResources: {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'malm-builder' } },
      },
    });
  });

  test('admits the install registry-qualified builder image and no other reference', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), [
      '-f',
      join(chart, 'ci/preparation.yaml'),
      '--set',
      'controller.registry.endpoint=https://registry.example.test',
      '--set',
      'controller.registry.caSecret.name=registry-ca',
      '--set',
      'controller.registry.clientSecret.name=registry-client',
      '--set-json',
      'controller.networkPolicy.registryEndpoints=[{"cidr":"10.42.0.0/16","port":443}]',
    ]);
    const policy = findResource(
      docs,
      'ValidatingAdmissionPolicy',
      'malm-preparation-builder-pods',
    )?.spec;
    const digest = 'sha256:' + '0'.repeat(64);
    // The build pod runs the reference the release installs from stage.json,
    // while the chart default stays in repository form. Admission accepts both,
    // at this one digest; the CEL is not evaluated outside a cluster here.
    expect(records(record(policy)['variables'])).toStrictEqual([
      {
        name: 'containers',
        expression:
          'object.spec.containers + (has(object.spec.initContainers) ? object.spec.initContainers : []) + (has(object.spec.ephemeralContainers) ? object.spec.ephemeralContainers : [])',
      },
      {
        name: 'builderImages',
        expression: `["malm/preparation-builder@${digest}","registry.example.test/malm/preparation-builder@${digest}"]`,
      },
      {
        name: 'podRunAsNonRoot',
        expression:
          'has(object.spec.securityContext) && has(object.spec.securityContext.runAsNonRoot) ? object.spec.securityContext.runAsNonRoot : false',
      },
      {
        name: 'podRunAsUser',
        expression:
          'has(object.spec.securityContext) && has(object.spec.securityContext.runAsUser) ? object.spec.securityContext.runAsUser : 0',
      },
    ]);
    const admitted = records(record(policy)['variables'])[1]?.['expression'];
    expect(admitted).toBe(
      `["malm/preparation-builder@${digest}","registry.example.test/malm/preparation-builder@${digest}"]`,
    );
    // Only those two exact references pass the membership rule.
    for (const refused of [
      `registry.example.test/malm/preparation-builder@sha256:${'a'.repeat(64)}`,
      'registry.example.test/malm/preparation-builder:v0.34.2-rootless',
      `registry.example.test/malm/other@${digest}`,
    ]) {
      expect(admitted).not.toContain(refused);
    }
    expect(
      records(record(policy)['validations']).find(
        (validation) =>
          validation['message'] ===
          'Builder pods must run only the pinned image preparation.builder.image.',
      )?.['expression'],
    ).toBe('variables.containers.all(c, c.image in variables.builderImages)');
  });

  test('wires the builder namespace and qualified image into the controller Deployment', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'), [
      '-f',
      join(chart, 'ci/preparation.yaml'),
      '--set',
      'controller.registry.endpoint=https://registry.example.test',
      '--set',
      'controller.registry.caSecret.name=registry-ca',
      '--set',
      'controller.registry.clientSecret.name=registry-client',
      '--set-json',
      'controller.networkPolicy.registryEndpoints=[{"cidr":"10.42.0.0/16","port":443}]',
    ]);
    const deployment = findResource(docs, 'Deployment', 'malm-controller');
    const controller = children(templateSpec(deployment), 'containers').find(
      (container) => container.name === 'controller',
    );
    const env = Object.fromEntries(
      children(controller, 'env').map((entry) => [String(entry['name']), entry['value']]),
    );
    const digest = 'sha256:' + '0'.repeat(64);
    const qualified = `registry.example.test/malm/preparation-builder@${digest}`;

    expect(env['CONTROLLER_PREPARATION_BUILDER_NAMESPACE']).toBe('malm-builder');
    // The ServiceAccount name follows the release fullname, so a non-default
    // release needs the rendered value rather than the schema default.
    expect(env['CONTROLLER_PREPARATION_BUILDER']).toBe('malm-preparation-builder');
    // The kubelet cannot pull the repository form.
    expect(env['CONTROLLER_PREPARATION_BUILDER_IMAGE']).toBe(qualified);
    expect(env['CONTROLLER_PREPARATION_BUILDER_IMAGE']).not.toBe(
      `malm/preparation-builder@${digest}`,
    );

    // The Deployment and admission share one helper, so the env value is
    // always an image admission admits.
    const policy = record(
      findResource(docs, 'ValidatingAdmissionPolicy', 'malm-preparation-builder-pods')?.spec,
    );
    const builderImages = records(policy['variables']).find(
      (variable) => variable['name'] === 'builderImages',
    );
    expect(JSON.parse(String(builderImages?.['expression']))).toStrictEqual([
      `malm/preparation-builder@${digest}`,
      qualified,
    ]);
  });

  test('renders no builder env when preparation pods are off', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'));
    const deployment = findResource(docs, 'Deployment', 'malm-controller');
    const controller = children(templateSpec(deployment), 'containers').find(
      (container) => container.name === 'controller',
    );
    const names = children(controller, 'env').map((entry) => entry.name);

    expect(names).not.toContain('CONTROLLER_PREPARATION_BUILDER_NAMESPACE');
    expect(names).not.toContain('CONTROLLER_PREPARATION_BUILDER');
    expect(names).not.toContain('CONTROLLER_PREPARATION_BUILDER_IMAGE');
  });

  test('names the admission policies after the release fullname', () => {
    const { docs } = render(join(chart, 'ci/preparation.yaml'), [
      '--set',
      'fullnameOverride=other',
    ]);
    expect(findResource(docs, 'ValidatingAdmissionPolicy', 'other-preparation-pods')).toBeDefined();
    expect(
      findResource(docs, 'ValidatingAdmissionPolicy', 'other-preparation-builder-pods'),
    ).toBeDefined();
    expect(
      findResource(docs, 'ValidatingAdmissionPolicyBinding', 'other-preparation-builder-pods')?.[
        'spec'
      ],
    ).toStrictEqual({
      policyName: 'other-preparation-builder-pods',
      validationActions: ['Deny'],
      matchResources: {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'malm-builder' } },
      },
    });
    // Two releases in one cluster cannot overwrite each other's policies.
    expect(
      findResource(docs, 'ValidatingAdmissionPolicy', 'malm-preparation-pods'),
    ).toBeUndefined();
  });
});
