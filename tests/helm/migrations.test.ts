import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { localBootstrapPrerequisites } from '../../apps/cli/src/server/lifecycle.ts';
import {
  chart,
  child,
  children,
  containers,
  findResource,
  helmAvailable,
  nameOf,
  podSpecs,
  record,
  render,
  templateSpec,
} from './helm.fixture.ts';
import type { Manifest } from './helm-manifest.schema.ts';

describe.skipIf(!helmAvailable)('charts/malm: migration and install lifecycle', () => {
  test('runs migrations as a release Job on install and a pre-upgrade hook', () => {
    const install = render(join(chart, 'ci/bundled.yaml'));
    const installAuth = findResource(install.docs, 'Secret', 'malm-auth-credentials');
    expect(child(installAuth?.metadata, 'annotations')).toMatchObject({
      'helm.sh/hook': 'pre-install,pre-upgrade',
      'helm.sh/hook-weight': '-20',
    });
    const installJob = install.docs.find(
      (doc) => doc.kind === 'Job' && nameOf(doc) === 'malm-migrate',
    );
    expect(installJob).toBeDefined();
    expect(child(installJob?.metadata, 'annotations')).toBeUndefined();

    const jobContainers = containers([installJob].filter((doc): doc is Manifest => Boolean(doc)));
    expect(jobContainers.map((container) => container.name)).toStrictEqual([
      'wait-for-database',
      'migrate',
      'runtime-roles',
      'finalize',
    ]);
    for (const container of jobContainers) {
      expect(container.resources).toHaveProperty('requests');
      expect(container.resources).toHaveProperty('limits');
    }

    const runtimeRoles = jobContainers.find((container) => container.name === 'runtime-roles');
    const runtimeRolesScript = (runtimeRoles?.command ?? []).join('\n');
    expect(runtimeRolesScript).toContain('ALTER ROLE malm_api');
    expect(runtimeRolesScript).toContain('ALTER ROLE malm_operator');
    expect(runtimeRolesScript).toContain('ALTER ROLE malm_gateway');
    expect(runtimeRolesScript).not.toContain('malm_discovery');
    expect(runtimeRolesScript).not.toMatch(
      /malm_dispatcher|malm_policy_operator|malm_model_gateway/u,
    );
    expect(runtimeRolesScript).toContain('\\getenv api_password API_DB_PASSWORD');
    expect(runtimeRolesScript).not.toMatch(/--set=(?:api|dispatcher|policy)_password/u);

    const finalize = jobContainers.find((container) => container.name === 'finalize');
    const finalizeScript = (finalize?.command ?? []).join('\n');
    expect(finalizeScript).toContain('public.malm_schema_complete');
    expect(finalizeScript).toContain('GRANT SELECT');
    expect(finalizeScript).toContain('INSERT INTO public.malm_schema_complete');

    const api = install.docs.find((doc) => doc.kind === 'Deployment' && nameOf(doc) === 'malm-api');
    const [apiGate] = children(templateSpec(api), 'initContainers');
    expect((apiGate?.command ?? []).join('\n')).toContain('public.malm_schema_complete');

    const upgrade = render(join(chart, 'ci/bundled.yaml'), ['--is-upgrade']);
    const upgradeJob = upgrade.docs.find(
      (doc) => doc.kind === 'Job' && nameOf(doc) === 'malm-migrate-upgrade',
    );
    expect(child(upgradeJob?.metadata, 'annotations')).toMatchObject({
      'helm.sh/hook': 'pre-upgrade',
      'helm.sh/hook-weight': '-10',
      'helm.sh/hook-delete-policy': 'before-hook-creation,hook-succeeded',
    });
    const upgradeAuth = findResource(upgrade.docs, 'Secret', 'malm-auth-credentials');
    expect(child(upgradeAuth?.metadata, 'annotations')).toMatchObject({
      'helm.sh/hook': 'pre-install,pre-upgrade',
      'helm.sh/hook-weight': '-20',
    });
  });

  test('the CLI probes the release resources needed by the local pre-upgrade migration', () => {
    const { docs } = render(undefined, [
      '--namespace',
      'malm',
      '--is-upgrade',
      '--set',
      'modelGateway.enabled=true',
      '--set',
      'modelGateway.modelConfig.existingSecret=malm-model-config',
    ]);
    const migration = findResource(docs, 'Job', 'malm-migrate-upgrade');
    const migrationAnnotations = record(child(migration?.metadata, 'annotations'));
    expect(migrationAnnotations['helm.sh/hook']).toBe('pre-upgrade');

    const wait = containers(migration ? [migration] : []).find(
      (container) => container.name === 'wait-for-database',
    );
    const urlEnv = wait?.env?.find((entry) => entry.name === 'MIGRATION_DATABASE_URL');
    const urlRef = record(child(urlEnv?.valueFrom, 'secretKeyRef'));
    const credentials = findResource(docs, 'Secret', String(urlRef['name']));
    const url = credentials?.stringData?.[String(urlRef['key'])];
    const service = findResource(docs, 'Service', URL.parse(String(url))?.hostname ?? '');
    expect(service).toBeDefined();
    const selector = record(service?.spec?.['selector']);
    expect(Object.keys(selector).length).toBeGreaterThan(0);
    const postgres = docs.find((doc) => {
      const labels = record(child(child(child(doc.spec, 'template'), 'metadata'), 'labels'));
      return (
        doc.kind === 'Deployment' &&
        Object.entries(selector).every(([key, value]) => labels[key] === value)
      );
    });
    expect(postgres).toBeDefined();

    const workloads = [migration, postgres].filter((doc): doc is Manifest => doc !== undefined);
    const podReferences = podSpecs(workloads).flatMap((pod) => [
      ['ServiceAccount', pod['serviceAccountName']],
      ...children(pod, 'imagePullSecrets').map((ref) => ['Secret', ref.name]),
      ...children(pod, 'volumes').flatMap((volume) => [
        ['PersistentVolumeClaim', child(volume['persistentVolumeClaim'], 'claimName')],
        ['ConfigMap', child(volume['configMap'], 'name')],
        ['Secret', child(volume['secret'], 'secretName')],
      ]),
    ]);
    const envReferences = containers(workloads).flatMap((container) =>
      (container.env ?? []).flatMap(({ valueFrom }) => [
        ['Secret', child(valueFrom?.['secretKeyRef'], 'name')],
        ['ConfigMap', child(valueFrom?.['configMapKeyRef'], 'name')],
      ]),
    );
    const references = [
      ['Deployment', nameOf(postgres)],
      ['Service', nameOf(service)],
      ...podReferences,
      ...envReferences,
    ];
    const prerequisites = new Set<string>();
    for (const [kind, name] of references) {
      if (typeof kind !== 'string' || typeof name !== 'string') {
        continue;
      }
      const resource = findResource(docs, kind, name);
      expect(nameOf(resource)).toBe(name);
      const annotations = record(child(resource?.metadata, 'annotations'));
      const hook = annotations['helm.sh/hook'];
      if (hook === undefined) {
        prerequisites.add(`${kind.toLowerCase()}/${name}`);
      } else {
        expect.assert(typeof hook === 'string');
        expect(hook.split(',')).toContain('pre-upgrade');
        expect(Number(annotations['helm.sh/hook-weight'])).toBeLessThan(
          Number(migrationAnnotations['helm.sh/hook-weight']),
        );
      }
    }
    expect([...localBootstrapPrerequisites].sort()).toStrictEqual([...prerequisites].sort());
  });

  test('scopes the completion marker to the release artifact', () => {
    for (const valuesFile of ['ci/bundled.yaml', 'ci/external.yaml'].map((name) =>
      join(chart, name),
    )) {
      const { docs } = render(valuesFile);
      const api = docs.find((doc) => doc.kind === 'Deployment' && nameOf(doc).endsWith('-api'));
      const [apiContainer] = children(templateSpec(api), 'containers');
      const artifact = apiContainer?.image ?? '';
      expect(artifact, valuesFile).toMatch(/^malm\/api[@:]/u);

      const finalize = containers(docs).find((container) => container.name === 'finalize');
      const finalizeScript = (finalize?.command ?? []).join('\n');
      expect(finalizeScript, valuesFile).toContain('ADD COLUMN IF NOT EXISTS artifact');
      expect(finalizeScript, valuesFile).toContain(`'${artifact}'`);

      const gateScripts = containers(docs)
        .map((container) => (container.command ?? []).join('\n'))
        .filter((script) => script.includes('SELECT 1 FROM public.malm_schema_complete'));
      expect(gateScripts, valuesFile).toHaveLength(3);
      for (const script of gateScripts) {
        expect(script, valuesFile).toContain(`WHERE artifact = '${artifact}'`);
      }
    }
  });

  test('external PostgreSQL skips the role-password step', () => {
    const { docs } = render(join(chart, 'ci/external.yaml'));
    const migrate = docs.find(
      (doc) => doc.kind === 'Job' && nameOf(doc) === 'malm-external-migrate',
    );
    expect(migrate).toBeDefined();
    const jobContainers = containers([migrate].filter((doc): doc is Manifest => Boolean(doc)));
    expect(jobContainers.map((container) => container.name)).toStrictEqual([
      'wait-for-database',
      'migrate',
      'finalize',
    ]);
    for (const container of jobContainers) {
      expect((container.command ?? []).join('\n')).not.toContain('ALTER ROLE');
      expect((container.env ?? []).map((entry) => entry.name)).not.toContain('API_DB_PASSWORD');
    }
  });

  test('keeps bundled data and the generated Secret on uninstall', () => {
    const { docs } = render(join(chart, 'ci/bundled.yaml'));
    for (const name of ['malm-postgresql', 'malm-redis', 'malm-object-store', 'malm-credentials']) {
      const resource = docs.find((doc) => nameOf(doc) === name);
      expect(resource, name).toBeDefined();
      expect(child(resource?.metadata, 'annotations')).toMatchObject({
        'helm.sh/resource-policy': 'keep',
      });
    }
  });
});
