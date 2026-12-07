import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect } from 'vitest';
import { parseAllDocuments } from 'yaml';
import { localControllerValues } from '../../apps/cli/src/server/local-controller.ts';
import {
  looseRecordListSchema,
  looseRecordSchema,
  manifestListSchema,
  manifestSchema,
  type Manifest,
} from './helm-manifest.schema.ts';

export const root = join(import.meta.dirname, '..', '..');
export const chart = join(root, 'charts/malm');

export const helmAvailable = (process.env['PATH'] ?? '').split(delimiter).some((directory) => {
  try {
    accessSync(join(directory, 'helm'), constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

/** The container runs GNU coreutils; macOS provides `gln` instead of `ln`. */
export const gnuLn = (() => {
  for (const name of ['gln', 'ln']) {
    for (const directory of (process.env['PATH'] ?? '').split(delimiter)) {
      const candidate = join(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
      } catch {
        continue;
      }
      try {
        const version = execFileSync(candidate, ['--version'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'] as const,
        });
        if (version.includes('GNU coreutils')) {
          return candidate;
        }
      } catch {
        // Not GNU; keep looking.
      }
    }
  }
  return undefined;
})();

export const parseManifest = (value: unknown): Manifest | undefined => {
  const parsed = manifestSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

export const child = (value: unknown, key: string): unknown => parseManifest(value)?.[key];

export const children = (value: unknown, key: string): Manifest[] => {
  const parsed = manifestListSchema.safeParse(child(value, key));
  return parsed.success ? parsed.data : [];
};

export const nameOf = (doc: Manifest | undefined): string => {
  const name = child(doc?.metadata, 'name');
  return typeof name === 'string' ? name : '';
};

export const namespaceOf = (doc: Manifest | undefined): string => {
  const namespace = child(doc?.metadata, 'namespace');
  return typeof namespace === 'string' ? namespace : '';
};

export const record = (value: unknown): Record<string, unknown> =>
  looseRecordSchema.safeParse(value).data ?? {};

export const records = (value: unknown): Record<string, unknown>[] =>
  looseRecordListSchema.safeParse(value).data ?? [];

export const findResource = (
  docs: Manifest[],
  kind: string,
  name: string,
  namespace?: string,
): Manifest | undefined =>
  docs.find(
    (doc) =>
      doc.kind === kind &&
      nameOf(doc) === name &&
      (namespace ? namespaceOf(doc) === namespace : true),
  );

export const templateSpec = (doc: Manifest | undefined): Manifest | undefined =>
  parseManifest(child(child(doc?.spec, 'template'), 'spec'));

export const render = (
  valuesFile?: string,
  extraArgs: string[] = [],
): { text: string; docs: Manifest[] } => {
  const args = ['template', 'malm', chart, ...(valuesFile ? ['-f', valuesFile] : []), ...extraArgs];
  const text = execFileSync('helm', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'] as const,
  });
  const docs = parseAllDocuments(text).flatMap((document) => {
    const parsed = manifestSchema.safeParse(document.toJS());
    return parsed.success ? [parsed.data] : [];
  });
  return { text, docs };
};

// The exact values `malm server up` passes on k3d once every activation gate
// is satisfied. Shared by the chart wiring and the owner-file behavior tests.
export const localControllerArgs = (id: string): string[] => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const { values, warning } = localControllerValues({
    gatewayAddress: '10.43.0.9',
    models: ['claude-sonnet-5-5'],
    reviewModels: ['claude-sonnet-5-5'],
    images: {
      controller: `k3d-malm-registry:5000/malm/controller@${digest}`,
      compute: `k3d-malm-registry:5000/malm/eval/compute@${digest}`,
      builder: `k3d-malm-registry:5000/malm/preparation-builder@${digest}`,
      runtime_sha256: 'b'.repeat(64),
    },
    controller: {
      id,
      apparmor: 'local-unavailable',
      addresses: {
        server: '172.18.0.2',
        agent: '172.18.0.3',
        preparationAgent: '172.18.0.5',
        registry: '172.18.0.4',
        api: '10.43.0.8',
        preparationDns: ['10.42.0.2/32', '10.42.1.2/32'],
      },
    },
  });
  if (warning !== undefined) {
    throw new Error(`local controller values are unavailable: ${warning}`);
  }
  return [
    '--namespace',
    'malm',
    '--set',
    'modelGateway.enabled=true',
    '--set',
    'modelGateway.modelConfig.existingSecret=malm-model-config',
    '--set',
    'controller.model.ca.existingSecret=malm-model-gateway-tls',
    '--set',
    'controller.model.baseUrl=https://10.43.0.9:3110',
    ...values,
  ];
};

export const podSpecs = (docs: Manifest[]): Manifest[] =>
  docs.flatMap((doc) => {
    if (!['Deployment', 'StatefulSet', 'Job'].includes(String(doc.kind))) {
      return [];
    }
    const pod = templateSpec(doc);
    return pod ? [pod] : [];
  });

export const containers = (docs: Manifest[]): Manifest[] =>
  podSpecs(docs).flatMap((pod) => [
    ...children(pod, 'initContainers'),
    ...children(pod, 'containers'),
  ]);

export const secretValues = (docs: Manifest[]): string[] =>
  docs.flatMap((doc) => {
    if (doc.kind !== 'Secret') {
      return [];
    }
    const values: string[] = [];
    for (const value of Object.values(doc.data ?? {})) {
      values.push(Buffer.from(String(value), 'base64').toString('utf8'));
    }
    for (const value of Object.values(doc.stringData ?? {})) {
      values.push(String(value));
    }
    return values;
  });

export const configMapValues = (docs: Manifest[]): string[] =>
  docs.flatMap((doc) =>
    doc.kind === 'ConfigMap' && doc.data ? Object.values(doc.data).map(String) : [],
  );

export const envLiteralValues = (docs: Manifest[]): string[] =>
  containers(docs).flatMap((container) =>
    (container.env ?? []).flatMap((entry) =>
      typeof entry.value === 'string' ? [entry.value] : [],
    ),
  );

export const commandValues = (docs: Manifest[]): string[] =>
  containers(docs).flatMap((container) => [
    ...(container.command ?? []),
    ...(container.args ?? []),
  ]);

export const expectNoSecretIn = (values: string[], secrets: string[]) => {
  for (const value of values) {
    for (const secret of secrets) {
      expect(value).not.toContain(secret);
    }
  }
};
