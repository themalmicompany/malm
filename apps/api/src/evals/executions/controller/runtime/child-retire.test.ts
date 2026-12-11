import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type * as Control from '../control.ts';
import { host } from './child-pod-host.fixture.ts';
import {
  accessUids,
  config,
  journal,
  name,
  namespace,
  podUid,
  policyUid,
  prepare,
  resetChildPodHost,
  reviewer,
  unit,
} from './child-pod.fixture.ts';
import { childHostProof } from './child-pod.ts';

vi.mock('../control.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<typeof Control>()),
    controllerKubectl: double.kubectl,
    kubernetesControl: double.control,
  };
});
vi.mock('../sandbox/kubernetes-child.ts', async () =>
  (await import('./child-pod-host.fixture.ts')).kubernetesChildDouble(),
);
vi.mock('../state.ts', async () => (await import('./child-pod-host.fixture.ts')).stateDouble());
vi.mock('./compute-access.ts', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    createComputeResource: double.create,
  };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const { host: double } = await import('./child-pod-host.fixture.ts');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    mkdir: double.mkdir,
    readdir: double.readdir,
    rename: double.rename,
  };
});

const run = promisify(execFile);
const kubectlBinary = (await run('which', ['kubectl'])).stdout.trim();

/** An API server that answers DELETE like kube-apiserver: a UID precondition mismatch is 409. */
const live = new Map<string, string>();
const deleted: string[] = [];
let api: Server;
let kubeconfig = '';

/** kube-apiserver's answer: 404 for a missing object, 409 when the UID precondition differs. */
const answer = (method: string | undefined, url: string, body: string) => {
  const uid = live.get(url);
  if (method !== 'DELETE' || uid === undefined) {
    return 404;
  }
  const wanted = /"uid":"([^"]+)"/u.exec(body)?.[1];
  if (wanted !== undefined && wanted !== uid) {
    return 409;
  }
  live.delete(url);
  deleted.push(url);
  return 200;
};

beforeAll(async () => {
  api = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      const code = answer(request.method, request.url ?? '', body || '{}');
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ apiVersion: 'v1', kind: 'Status', code }));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  kubeconfig = join(await mkdtemp(join(tmpdir(), 'retire-')), 'kubeconfig');
  await writeFile(
    kubeconfig,
    `apiVersion: v1
kind: Config
clusters: [{name: c, cluster: {server: "http://127.0.0.1:${String(port)}"}}]
users: [{name: u, user: {}}]
contexts: [{name: x, context: {cluster: c, user: u}}]
current-context: x
`,
  );
});

afterAll(() => api.close());

beforeEach(() => {
  resetChildPodHost();
  live.clear();
  deleted.length = 0;
});

const base = `/apis/rbac.authorization.k8s.io/v1`;
const objects = {
  [`/api/v1/namespaces/${namespace}/pods/${name}`]: podUid,
  [`/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies/${name}`]: policyUid,
  [`/api/v1/namespaces/${namespace}/serviceaccounts/${name}`]: accessUids.serviceaccount,
  [`${base}/namespaces/${namespace}/roles/${name}`]: accessUids.role,
  [`${base}/namespaces/${namespace}/rolebindings/${name}`]: accessUids.rolebinding,
  [`${base}/clusterroles/${name}`]: accessUids.clusterrole,
  [`${base}/clusterrolebindings/${name}`]: accessUids.clusterrolebinding,
};

/** The operator command a retained child's error tells the human to paste into a shell. */
const seed = () => {
  for (const [path, uid] of Object.entries(objects)) {
    live.set(path, uid);
  }
};

const operatorCommand = async () => {
  await prepare();
  host.facts.set(join(journal, 'retained.json'), {
    reason: 'Child output differs from its declared SHA-256.',
    observed_at: '2026-11-26T10:00:00.000Z',
  });
  host.facts.set(join(journal, 'access.json'), {
    intent_id: randomUUID(),
    reviewer_pod: reviewer,
    serviceaccount_uid: accessUids.serviceaccount,
    role_uid: accessUids.role,
    rolebinding_uid: accessUids.rolebinding,
    clusterrole_uid: accessUids.clusterrole,
    clusterrolebinding_uid: accessUids.clusterrolebinding,
    observed_at: '2026-11-26T10:00:00.000Z',
  });
  const operator = {
    ...config,
    CONTROLLER_KUBECTL: kubectlBinary,
    CONTROLLER_KUBECONFIG: kubeconfig,
  };
  const error = await childHostProof(operator, unit).catch((caught: unknown) => caught);
  const message = error instanceof Error ? error.message : '';
  return /before retrying: (.+)$/u.exec(message)?.[1] ?? '';
};

const paste = (command: string) =>
  run('sh', ['-c', command]).then(
    () => 0,
    (error: { code: number }) => error.code,
  );

test('the operator command deletes the journaled objects when their UIDs match', async () => {
  const command = await operatorCommand();
  seed();

  await expect(paste(command)).resolves.toBe(0);

  expect(deleted).toStrictEqual(Object.keys(objects));
  expect([...live.keys()]).toStrictEqual([]);
});

test('the operator command refuses a same-named object with another UID', async () => {
  const command = await operatorCommand();
  seed();
  live.set(Object.keys(objects)[0] ?? '', 'a-replacement-pod-uid');

  await expect(paste(command)).resolves.not.toBe(0);

  expect(deleted).toStrictEqual([]);
  expect(live.size).toBe(Object.keys(objects).length);
});
