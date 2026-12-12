import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  chart,
  child,
  children,
  commandValues,
  configMapValues,
  containers,
  envLiteralValues,
  expectNoSecretIn,
  findResource,
  helmAvailable,
  localControllerArgs,
  nameOf,
  podSpecs,
  record,
  render,
  root,
  secretValues,
  templateSpec,
} from './helm.fixture.ts';

describe.skipIf(!helmAvailable)('charts/malm: the chart renders and lints', () => {
  test('lints', () => {
    expect(() =>
      execFileSync('helm', ['lint', chart], { cwd: root, encoding: 'utf8' }),
    ).not.toThrow();
  });

  for (const valuesFile of ['ci/bundled.yaml', 'ci/external.yaml'].map((name) =>
    join(chart, name),
  )) {
    test(`renders ${valuesFile} with restricted containers and no leaked credentials`, () => {
      const { text, docs } = render(valuesFile);
      expect(docs.length).toBeGreaterThan(0);

      expect(text).not.toMatch(/organization-policy|ORGANIZATION_ACTION|auth\/lifecycle\/main/iu);

      for (const pod of podSpecs(docs)) {
        const controllerPod = children(pod, 'containers').some(
          (container) => container.name === 'controller',
        );
        if (controllerPod) {
          // The controller image runs as uid 0:2000 to chown state to gid 2000
          // and keep its own token 0400; a runAsNonRoot pod cannot start it.
          expect(pod.securityContext).not.toHaveProperty('runAsNonRoot');
        } else {
          expect(child(pod, 'securityContext')).toMatchObject({ runAsNonRoot: true });
        }
        expect(child(pod, 'securityContext')).toMatchObject({
          seccompProfile: { type: 'RuntimeDefault' },
        });
      }
      const rendered = containers(docs);
      expect(rendered.length).toBeGreaterThan(0);
      for (const container of rendered) {
        expect(String(container.name), 'every container has a name').toBeTruthy();
        expect(container.securityContext).toMatchObject({
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
        });
        expect(child(container.securityContext, 'capabilities')).toMatchObject({ drop: ['ALL'] });
        expect(container.securityContext).not.toHaveProperty('privileged', true);
      }

      const secrets = secretValues(docs).filter((value) => value.length > 0);
      expect(secrets.length).toBeGreaterThan(0);
      expectNoSecretIn(configMapValues(docs), secrets);
      expectNoSecretIn(envLiteralValues(docs), secrets);
      expectNoSecretIn(commandValues(docs), secrets);
    });
  }

  const renderExternal = () =>
    render(join(chart, 'ci/external.yaml'), [
      '--set',
      'secretKeys.existingSecret=malm-secret-keys',
    ]);

  test('external values render the private TLS model gateway', () => {
    const { docs } = renderExternal();
    const service = docs.find(
      (doc) => doc.kind === 'Service' && nameOf(doc) === 'malm-external-model-gateway',
    );
    expect(service).toBeDefined();
    expect(children(child(service, 'spec'), 'ports')).toMatchObject([
      { port: 3110, targetPort: 'model' },
    ]);

    const tls = docs.find(
      (doc) => doc.kind === 'Secret' && nameOf(doc) === 'malm-external-model-gateway-tls',
    );
    expect(tls).toMatchObject({ type: 'kubernetes.io/tls' });
    expect(Object.keys(tls?.data ?? {}).sort()).toStrictEqual(['ca.crt', 'tls.crt', 'tls.key']);
  });

  test('external values keep secret keys from the gateway and give them to the API', () => {
    const { docs } = renderExternal();
    const deployment = findResource(docs, 'Deployment', 'malm-external-model-gateway');
    const gatewayPod = templateSpec(deployment);
    const [gateway] = children(gatewayPod, 'containers');
    expect(
      children(gateway, 'env').find((entry) => entry.name === 'PRIVATE_TLS_CERT_FILE'),
    ).toMatchObject({ value: '/var/lib/malm-private/tls/tls.crt' });

    expect((gateway?.volumeMounts ?? []).map((mount) => mount.mountPath).sort()).toStrictEqual([
      '/run/malm-control-ca.pem',
      '/var/lib/malm-private',
    ]);
    expect(children(gateway, 'env').map((entry) => entry.name)).not.toContain(
      'CONNECTION_KEYS_FILE',
    );
    expect((gatewayPod?.volumes ?? []).map((volume) => volume.name).sort()).toStrictEqual([
      'model-config',
      'private',
      'tls',
    ]);

    // The flag is active: the API still gets its secret keys; the gateway does not.
    const api = findResource(docs, 'Deployment', 'malm-external-api');
    const [apiContainer] = children(templateSpec(api), 'containers');
    expect(children(apiContainer, 'env').map((entry) => entry.name)).toContain(
      'CONNECTION_KEYS_FILE',
    );
  });

  test('the chart marks only the model gateway pods and names them to the controller', () => {
    const { docs } = render(undefined, localControllerArgs('a0000000-0000-4000-8000-000000000004'));
    const gateway = findResource(docs, 'Deployment', 'malm-model-gateway');
    expect(
      record(child(child(child(gateway?.spec, 'template'), 'metadata'), 'labels')),
    ).toStrictEqual({
      'app.kubernetes.io/name': 'malm',
      'app.kubernetes.io/instance': 'malm',
      'app.kubernetes.io/component': 'model-gateway',
    });

    const controller = findResource(docs, 'Deployment', 'malm-controller');
    const [container] = children(templateSpec(controller), 'containers');
    const namespaceEnv = children(container, 'env').find(
      (entry) => entry.name === 'CONTROLLER_MODEL_GATEWAY_NAMESPACE',
    );
    expect(namespaceEnv).toStrictEqual({
      name: 'CONTROLLER_MODEL_GATEWAY_NAMESPACE',
      value: 'malm',
    });
  });

  test('secret keys reach the API, report publisher and controller as a private 0400 copy', () => {
    const args = ['-f', join(chart, 'ci/controller.yaml')];
    const pods = (extra: string[]) => {
      const { docs } = render(undefined, [...args, ...extra]);
      return docs
        .filter((doc) => doc.kind === 'Deployment')
        .map((doc) => ({
          component: String(
            record(child(child(child(doc.spec, 'template'), 'metadata'), 'labels'))[
              'app.kubernetes.io/component'
            ],
          ),
          pod: templateSpec(doc),
        }))
        .filter(({ component }) => ['api', 'report-publisher', 'controller'].includes(component));
    };

    const without = pods([]);
    expect(without.map(({ component }) => component).sort()).toStrictEqual([
      'api',
      'controller',
      'report-publisher',
    ]);
    for (const { pod } of without) {
      expect(JSON.stringify(pod)).not.toContain('secret-keys');
    }

    for (const { component, pod } of pods([
      '--set',
      'secretKeys.existingSecret=malm-secret-keys',
    ])) {
      const init = children(pod, 'initContainers').find(
        (container) => container.name === 'install-secret-keys',
      );
      // The controller pod has no fsGroup and a uid 0 main container.
      expect(init?.command, component).toStrictEqual([
        'install',
        '-m',
        '0400',
        '/run/secret-keys-secret/secret-keys.json',
        '/run/malm/secret-keys.json',
      ]);
      expect(child(init, 'securityContext'), component).toMatchObject({
        runAsUser: component === 'controller' ? 0 : 1000,
        readOnlyRootFilesystem: true,
      });
      expect(init?.volumeMounts, component).toStrictEqual([
        {
          name: 'secret-keys-secret',
          mountPath: '/run/secret-keys-secret',
          readOnly: true,
        },
        { name: 'secret-keys', mountPath: '/run/malm' },
      ]);

      const volumes = children(pod, 'volumes');
      expect(
        volumes.find((volume) => volume.name === 'secret-keys-secret'),
        component,
      ).toStrictEqual({
        name: 'secret-keys-secret',
        secret: { secretName: 'malm-secret-keys', defaultMode: 0o440 },
      });
      expect(
        volumes.find((volume) => volume.name === 'secret-keys'),
        component,
      ).toStrictEqual({ name: 'secret-keys', emptyDir: { medium: 'Memory' } });

      const main = children(pod, 'containers').find((container) => container.name === component);
      expect(
        children(main, 'env').find((entry) => entry.name === 'CONNECTION_KEYS_FILE'),
        component,
      ).toStrictEqual({ name: 'CONNECTION_KEYS_FILE', value: '/run/malm/secret-keys.json' });
      expect(
        children(main, 'volumeMounts').filter((mount) => mount.name === 'secret-keys'),
        component,
      ).toStrictEqual([{ name: 'secret-keys', mountPath: '/run/malm', readOnly: true }]);
    }
  });

  test('the model gateway init clears setgid on its private directories', () => {
    const { docs } = render(join(chart, 'ci/external.yaml'), [
      '--set',
      'secretKeys.existingSecret=malm-secret-keys',
    ]);
    const deployment = docs.find(
      (doc) => doc.kind === 'Deployment' && nameOf(doc) === 'malm-external-model-gateway',
    );
    const init = children(templateSpec(deployment), 'initContainers').find(
      (container) => container.name === 'prepare-private-paths',
    );
    const script = (init?.command ?? []).join('\n');
    // GNU chmod keeps a directory's setgid bit under a plain numeric mode, so
    // the strict `(mode & 0o7777) !== 0o700` check would reject the inherited
    // 2700. Clear setgid explicitly on both directories.
    expect(script).toContain('chmod g-s /var/lib/malm-private/model /var/lib/malm-private/tls');
  });

  test('wires built-in sign-in without any external identity settings', () => {
    const { docs } = render(join(chart, 'ci/bundled.yaml'));
    const api = docs.find((doc) => doc.kind === 'Deployment' && nameOf(doc) === 'malm-api');
    const [apiContainer] = children(templateSpec(api), 'containers');
    const env = apiContainer?.env ?? [];
    const names = env.map((entry) => entry.name);
    for (const name of ['AUTH_DATABASE_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL']) {
      expect(names).toContain(name);
    }
    expect(env.find((entry) => entry.name === 'BETTER_AUTH_URL')?.value).toBe(
      'http://localhost:3100',
    );
    for (const name of ['AUTH_DATABASE_URL', 'BETTER_AUTH_SECRET']) {
      const entry = env.find((item) => item.name === name);
      expect(entry?.value).toBeUndefined();
      expect(child(child(entry?.valueFrom, 'secretKeyRef'), 'name')).toBe('malm-auth-credentials');
    }
  });

  test('the auth credentials Secret is a pre-upgrade hook the migrate job reads', () => {
    const { docs } = render(join(chart, 'ci/bundled.yaml'));
    // The pre-upgrade migrate hook reads the auth password, so its Secret is an
    // earlier hook rather than a release resource applied after hooks.
    const authSecret = docs.find(
      (doc) => doc.kind === 'Secret' && nameOf(doc) === 'malm-auth-credentials',
    );
    expect(child(authSecret?.metadata, 'annotations')).toStrictEqual({
      'helm.sh/hook': 'pre-install,pre-upgrade',
      'helm.sh/hook-weight': '-20',
      'helm.sh/hook-delete-policy': 'before-hook-creation',
      'helm.sh/resource-policy': 'keep',
    });
    expect(
      String(child(authSecret?.stringData, 'better-auth-secret')).length,
    ).toBeGreaterThanOrEqual(32);

    const migrate = docs.find((doc) => doc.kind === 'Job' && nameOf(doc) === 'malm-migrate');
    const authPassword = containers(migrate ? [migrate] : [])
      .flatMap((container) => container.env ?? [])
      .find((entry) => entry.name === 'AUTH_DB_PASSWORD');
    expect(child(child(authPassword?.valueFrom, 'secretKeyRef'), 'name')).toBe(
      'malm-auth-credentials',
    );
    const runtimeRoles = containers(migrate ? [migrate] : []).find(
      (container) => container.name === 'runtime-roles',
    );
    const script = (runtimeRoles?.command ?? []).join('\n');
    expect(script).toContain("ALTER ROLE malm_auth LOGIN PASSWORD :'auth_password';");
    expect(script).not.toMatch(/CREATE ROLE malm_auth|GRANT[^;]*malm_auth/u);
  });
});

if (!helmAvailable) {
  console.warn('helm is not installed; skipping charts/malm rendering tests.');
}

// CI installs helm; a missing binary there must fail, not silently skip the chart checks.
test.runIf(process.env['CI'] === 'true')('helm is installed in CI', () => {
  expect(helmAvailable).toBe(true);
});
