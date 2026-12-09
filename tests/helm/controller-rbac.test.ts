import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, test } from 'vitest';
import {
  chart,
  children,
  findResource,
  gnuLn,
  helmAvailable,
  localControllerArgs,
  records,
  render,
  templateSpec,
} from './helm.fixture.ts';
import { ruleStringsSchema, type Manifest } from './helm-manifest.schema.ts';

describe.skipIf(!helmAvailable)('charts/malm: the controller RBAC and local install', () => {
  test('lets the controller delete every kind it creates', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'));
    const strings = (value: unknown) => ruleStringsSchema.parse(value);
    const controllerRoles = docs.filter(
      (doc) =>
        ['Role', 'ClusterRole'].includes(String(doc.kind)) &&
        String(records([doc['metadata']])[0]?.['name']).startsWith('malm-controller'),
    );
    const missing = controllerRoles.flatMap((doc) =>
      records(doc['rules'])
        .filter((rule) => {
          const verbs = strings(rule['verbs']);
          return verbs.includes('create') && !verbs.includes('delete');
        })
        // Subresources such as pods/exec are actions, not objects to clean up.
        .flatMap((rule) => strings(rule['resources']).filter((name) => !name.includes('/')))
        .map(
          (name) =>
            `${String(doc.kind)}/${String(records([doc['metadata']])[0]?.['name'])}: ${name}`,
        ),
    );
    // The trial Role, the cluster Role and the default-namespace discovery Role.
    expect(controllerRoles.length).toBeGreaterThanOrEqual(3);
    expect(missing).toStrictEqual([]);
  });

  test('scopes controller and child RBAC to the call sites exactly', () => {
    const { docs } = render(join(chart, 'ci/controller.yaml'));
    const rulesOf = (kind: string, name: string, namespace?: string) =>
      records(findResource(docs, kind, name, namespace)?.['rules']);

    expect(rulesOf('Role', 'malm-controller', 'malm-rehearsal')).toStrictEqual([
      { apiGroups: [''], resources: ['pods'], verbs: ['create', 'delete', 'get', 'list', 'watch'] },
      { apiGroups: [''], resources: ['pods/exec'], verbs: ['create', 'get'] },
      {
        apiGroups: [''],
        resources: ['persistentvolumeclaims'],
        verbs: ['create', 'delete', 'get', 'list'],
      },
      { apiGroups: [''], resources: ['serviceaccounts'], verbs: ['create', 'delete', 'get'] },
      {
        apiGroups: ['networking.k8s.io'],
        resources: ['networkpolicies'],
        verbs: ['create', 'delete', 'get', 'patch'],
      },
      {
        apiGroups: ['rbac.authorization.k8s.io'],
        resources: ['roles', 'rolebindings'],
        verbs: ['create', 'delete', 'get'],
      },
    ]);

    expect(rulesOf('ClusterRole', 'malm-controller')).toStrictEqual([
      { apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list'] },
      { apiGroups: [''], resources: ['nodes/proxy'], verbs: ['get'] },
      { apiGroups: [''], resources: ['persistentvolumes'], verbs: ['get', 'list', 'patch'] },
      {
        apiGroups: [''],
        resources: ['namespaces'],
        resourceNames: ['malm-rehearsal'],
        verbs: ['get'],
      },
      {
        apiGroups: ['rbac.authorization.k8s.io'],
        resources: ['clusterroles', 'clusterrolebindings'],
        verbs: ['create', 'delete', 'get'],
      },
    ]);

    // nodes/proxy is rehearsal or local install only and off by default (FOUND-225 follow-up).
    const withoutProxy = render(join(chart, 'ci/controller.yaml'), [
      '--set',
      'controller.nodeProxyAccess.enabled=false',
    ]);
    expect(
      records(findResource(withoutProxy.docs, 'ClusterRole', 'malm-controller')?.['rules']),
    ).toStrictEqual(
      rulesOf('ClusterRole', 'malm-controller').filter(
        (rule) =>
          !isDeepStrictEqual(rule, { apiGroups: [''], resources: ['nodes/proxy'], verbs: ['get'] }),
      ),
    );
    expect(withoutProxy.text).not.toContain('nodes/proxy');
    expect(() =>
      render(join(chart, 'ci/controller.yaml'), ['--set', 'controller.rehearsal.enabled=false']),
    ).toThrow(/nodeProxyAccess/u);

    expect(rulesOf('Role', 'malm-controller-discovery', 'default')).toStrictEqual([
      { apiGroups: [''], resources: ['services'], resourceNames: ['kubernetes'], verbs: ['get'] },
      {
        apiGroups: ['discovery.k8s.io'],
        resources: ['endpointslices'],
        verbs: ['get', 'list'],
      },
    ]);

    expect(rulesOf('Role', 'malm-child', 'malm-rehearsal')).toStrictEqual([
      {
        apiGroups: [''],
        resources: ['pods', 'persistentvolumeclaims'],
        verbs: ['get', 'list', 'watch'],
      },
      { apiGroups: [''], resources: ['pods/exec'], verbs: ['get', 'create'] },
      { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
      { apiGroups: ['networking.k8s.io'], resources: ['networkpolicies'], verbs: ['get'] },
    ]);

    expect(rulesOf('ClusterRole', 'malm-child')).toStrictEqual([
      { apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list'] },
      {
        apiGroups: [''],
        resources: ['namespaces'],
        resourceNames: ['malm-rehearsal'],
        verbs: ['get'],
      },
    ]);
  });

  test('grants plan Secret access only when localPlanSecrets is on', () => {
    const values = join(chart, 'ci/controller.yaml');
    const secretsRule = {
      apiGroups: [''],
      resources: ['secrets'],
      verbs: ['create', 'delete', 'get', 'list'],
    };
    const trialRules = (docs: Manifest[]) =>
      records(findResource(docs, 'Role', 'malm-controller', 'malm-rehearsal')?.['rules']);
    const off = render(values).docs;
    const on = render(values, ['--set', 'api.localPlanSecrets=true']).docs;

    expect(trialRules(off)).not.toContainEqual(secretsRule);
    expect(findResource(off, 'Role', 'malm-controller-plan')).toStrictEqual(undefined);
    expect(trialRules(on)).toContainEqual(secretsRule);
    // In the release namespace the controller reads only the server plan token.
    expect(records(findResource(on, 'Role', 'malm-controller-plan')?.['rules'])).toStrictEqual([
      {
        apiGroups: [''],
        resources: ['secrets'],
        resourceNames: ['malm-claude-plan'],
        verbs: ['get'],
      },
    ]);
  });

  test('refuses an incomplete controller install', () => {
    const values = join(chart, 'ci/controller.yaml');
    expect(() => render(values, ['--set', 'controller.id='])).toThrow(/controller.id/u);
    expect(() =>
      render(values, [
        '--set',
        'controller.networkPolicy.enabled=false',
        '--set-json',
        'controller.networkPolicy.apiServerEndpoints=[]',
      ]),
    ).toThrow(/CONTROLLER_KUBE_API_EGRESS/u);
    expect(() => render(values, ['--set', 'trials.namespace=malm-trials'])).toThrow(
      /malm-rehearsal/u,
    );
    expect(() =>
      render(values, [
        '--set',
        'controller.rehearsal.enabled=false',
        '--set',
        'controller.trialApparmor=required',
        '--set',
        'controller.nodeProxyAccess.enabled=false',
      ]),
    ).toThrow(/external PostgreSQL/u);
  });

  test('renders an explicit local install for the AppArmor fallback', () => {
    const values = join(chart, 'ci/controller.yaml');
    const localInstall = [
      '--set',
      'controller.rehearsal.enabled=false',
      '--set',
      'controller.localInstall=true',
      '--set',
      'controller.trialApparmor=local-unavailable',
      '--set',
      'trials.namespace=malm-trials',
      '--set',
      'controller.model.baseUrl=https://10.68.0.2:8443',
      '--set',
      'controller.model.ca.existingSecret=malm-model-ca',
      '--set-json',
      'controller.protectedAddresses=["10.0.0.1"]',
      '--set',
      'controller.registry.endpoint=https://malm-registry:5000',
      '--set',
      'controller.registry.caSecret.name=malm-registry-ca',
      '--set',
      'controller.registry.clientSecret.name=malm-registry-push',
      '--set',
      `controller.computeImage=malm-registry:5000/malm/eval/compute@sha256:${'0'.repeat(64)}`,
      '--set-json',
      'controller.networkPolicy.registryEndpoints=[{"cidr":"10.42.0.0/16","port":443}]',
    ];
    const { docs } = render(values, localInstall);
    const deployment = findResource(docs, 'Deployment', 'malm-controller');
    const [controller] = children(templateSpec(deployment), 'containers');
    const env = Object.fromEntries(
      children(controller, 'env').map((entry) => [String(entry['name']), entry['value']]),
    );
    expect(env['CONTROLLER_LOCAL_INSTALL']).toBe('1');
    expect(env['CONTROLLER_TRIAL_APPARMOR']).toBe('local-unavailable');
    expect(env['CONTROLLER_REHEARSAL']).toBe('0');

    // nodes/proxy is GET only (configz, runningpods); kubelet exec, attach and portforward need create.
    expect(
      records(findResource(docs, 'ClusterRole', 'malm-controller')?.['rules']).filter((rule) =>
        String(rule['resources']).includes('nodes/proxy'),
      ),
    ).toStrictEqual([{ apiGroups: [''], resources: ['nodes/proxy'], verbs: ['get'] }]);
    // A controller that is not a local install is refused nodes/proxy.
    expect(() =>
      render(values, [
        ...localInstall,
        '--set',
        'controller.localInstall=false',
        '--set',
        'controller.trialApparmor=required',
      ]),
    ).toThrow(/controller\.nodeProxyAccess\.enabled is allowed only with/u);

    expect(() =>
      render(values, [...localInstall, '--set', 'controller.rehearsal.enabled=true']),
    ).toThrow(/different install modes/u);
    expect(() =>
      render(values, [...localInstall, '--set-json', 'controller.protectedAddresses=[]']),
    ).toThrow(/protectedAddresses/u);
    expect(() => render(values, [...localInstall, '--set', 'controller.model.baseUrl='])).toThrow(
      /model.baseUrl/u,
    );
    expect(() =>
      render(values, [...localInstall, '--set', 'controller.registry.endpoint=']),
    ).toThrow(/production or controller\.localInstall/u);
  });

  test('keeps the non-local prepare-state init container byte-identical', () => {
    const { text } = render(join(chart, 'ci/controller.yaml'));
    const init = /^ {8}- name: prepare-state\n[\s\S]*?(?=^ {6}containers:)/mu.exec(text)?.[0];
    expect(init).toMatchInlineSnapshot(`
      "        - name: prepare-state
                image: malm/controller:development
                imagePullPolicy: IfNotPresent
                command:
                  - sh
                  - -ec
                  - chown 0:2000 /var/lib/malm && chmod 0750 /var/lib/malm && install -d -o 0 -g 0 -m 0700 /var/lib/malm/work
                resources:
                  requests:
                    cpu: 25m
                    memory: 32Mi
                  limits:
                    cpu: 250m
                    memory: 256Mi
                securityContext:
                  allowPrivilegeEscalation: false
                  readOnlyRootFilesystem: true
                  capabilities:
                    drop:
                      - ALL
                    add:
                      - CHOWN
                volumeMounts:
                  - name: state
                    mountPath: /var/lib/malm
      "
    `);
  });

  test('renders the CLI local controller values and creates the owner without clobbering it', () => {
    const id = 'a0000000-0000-4000-8000-000000000001';
    const args = localControllerArgs(id);
    const { docs } = render(undefined, args);
    const pod = templateSpec(findResource(docs, 'Deployment', 'malm-controller'));
    const init = children(pod, 'initContainers').find(
      (container) => container.name === 'prepare-state',
    );
    const env = children(children(pod, 'containers')[0], 'env');
    expect(init?.env).toStrictEqual([env.find((entry) => entry['name'] === 'CONTROLLER_ID')]);
    expect(init?.env).toStrictEqual([{ name: 'CONTROLLER_ID', value: id }]);
    const script = init?.command?.[2];
    expect(script).toContain('umask 077\n');
    expect(script).toContain('owner=$(mktemp /var/lib/malm/.owner.XXXXXX)\n');
    expect(script).toContain(
      'printf \'{"protocol":"malm_controller_state_v1","controller_id":"%s"}\\n\' "$CONTROLLER_ID" > "$owner"\n',
    );
    expect(script).toContain('ln -T -- "$owner" /var/lib/malm/owner.json ||');
    expect(script).not.toContain(id);
    expect(findResource(docs, 'StorageClass', 'malm-trial-disk')).toBeDefined();
    expect(findResource(docs, 'Namespace', 'malm-trials')).toBeDefined();
    expect(findResource(docs, 'Namespace', 'malm-preparation')).toBeDefined();
    expect(findResource(docs, 'Namespace', 'malm-builder')).toBeDefined();
    expect(
      env.find((entry) => entry.name === 'CONTROLLER_PREPARATION_BUILDER_IMAGE'),
    ).toStrictEqual({
      name: 'CONTROLLER_PREPARATION_BUILDER_IMAGE',
      value: `k3d-malm-registry:5000/malm/preparation-builder@sha256:${'a'.repeat(64)}`,
    });
    // The JSON schema also rejects uppercase. Exercise the template rule independently.
    expect(() =>
      render(undefined, [
        ...args,
        '--skip-schema-validation',
        '--set',
        `controller.id=${id.toUpperCase()}`,
      ]),
    ).toThrow(/controller.id must be a lowercase UUID/u);
  });

  test('the local-install prepare-state init creates the work root with 0700', () => {
    const id = 'a0000000-0000-4000-8000-000000000003';
    const { docs } = render(undefined, localControllerArgs(id));
    const pod = templateSpec(findResource(docs, 'Deployment', 'malm-controller'));
    const init = children(pod, 'initContainers').find(
      (container) => container.name === 'prepare-state',
    );
    const script = String(init?.command?.[2]);
    expect(script).toContain('install -d -o 0 -g 0 -m 0700 /var/lib/malm/work\n');
  });

  test.skipIf(gnuLn === undefined)(
    'the rendered owner init keeps an existing owner.json untouched',
    () => {
      const id = 'a0000000-0000-4000-8000-000000000002';
      const { docs } = render(undefined, localControllerArgs(id));
      const pod = templateSpec(findResource(docs, 'Deployment', 'malm-controller'));
      const init = children(pod, 'initContainers').find(
        (container) => container.name === 'prepare-state',
      );
      const script = String(init?.command?.[2]);
      expect(script).toContain('umask 077\n');

      const scratch = mkdtempSync(join(tmpdir(), 'malm-owner-'));
      try {
        const state = join(scratch, 'state');
        mkdirSync(state);
        // The init container runs as root and only ownership needs a stub. The
        // real GNU ln (gln on macOS, coreutils in Linux CI) runs the -T link,
        // and the real install creates the work directory with 0700. As the
        // test user cannot set root ownership, drop only the -o/-g options from
        // the rendered install command (chown is already stubbed) and run it.
        const bin = join(scratch, 'bin');
        mkdirSync(bin);
        writeFileSync(join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        symlinkSync(gnuLn ?? 'ln', join(bin, 'ln'));
        const environment = {
          ...process.env,
          CONTROLLER_ID: id,
          PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
        };
        const asUser = script.replace(
          'install -d -o 0 -g 0 -m 0700 /var/lib/malm/work',
          'install -d -m 0700 /var/lib/malm/work',
        );
        const runInit = () =>
          execFileSync('sh', ['-ec', asUser.replaceAll('/var/lib/malm', state)], {
            env: environment,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'] as const,
          });

        runInit();
        const owner = join(state, 'owner.json');
        expect(readFileSync(owner, 'utf8')).toBe(
          `{"protocol":"malm_controller_state_v1","controller_id":"${id}"}\n`,
        );
        expect(statSync(owner).mode & 0o777).toBe(0o600);
        const work = join(state, 'work');
        expect(statSync(work).mode & 0o777).toBe(0o700);
        expect(readdirSync(state).sort()).toStrictEqual(['owner.json', 'work']);

        // An owner written by another install survives byte-for-byte: the script
        // succeeds without replacing it, and the controller refuses the mismatch.
        const other = `{"protocol":"malm_controller_state_v1","controller_id":"b0000000-0000-4000-8000-000000000002"}\n`;
        writeFileSync(owner, other, { mode: 0o600 });
        runInit();
        expect(readFileSync(owner, 'utf8')).toBe(other);
        expect(readdirSync(state).sort()).toStrictEqual(['owner.json', 'work']);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  test('requires rehearsal or a local install for the AppArmor fallback and nodes/proxy', () => {
    const values = join(chart, 'ci/controller.yaml');
    expect(() =>
      render(values, [
        '--set',
        'controller.rehearsal.enabled=false',
        '--set',
        'controller.nodeProxyAccess.enabled=false',
        '--set',
        'controller.trialApparmor=local-unavailable',
      ]),
    ).toThrow(/localInstall/u);
    expect(() => render(values, ['--set', 'controller.rehearsal.enabled=false'])).toThrow(
      /nodeProxyAccess/u,
    );
  });
});
