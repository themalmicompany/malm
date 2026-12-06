import { EventEmitter } from 'node:events';
import { describe, expect, test, vi } from 'vitest';
import { redactToolOutput } from '../../apps/cli/src/server/lifecycle.ts';
import { serverLogs, serverReset, serverStatus } from '../../apps/cli/src/server/operations.ts';
import { streamProcess } from '../../apps/cli/src/server/process.ts';
import { apiImageRepository, helmImage, kubectlImage } from '../../apps/cli/src/server/images.ts';
import { printProgress } from '../../apps/cli/src/presentation.ts';

import {
  useServerEnvironment,
  adminLine,
  contentTag,
  response,
  defaultRespond,
  runningServer,
  seedState,
  seedKubeconfig,
} from './server.fixture.ts';

const boundary = vi.hoisted(() => ({
  remove: vi.fn(),
  list: vi.fn<() => Promise<string[]>>(() => Promise.resolve([])),
}));
vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  readCredentialProfile: vi.fn(),
  writeCredentialProfile: vi.fn(),
  removeCredentialProfile: boundary.remove,
  listCredentialProfiles: boundary.list,
}));

useServerEnvironment();

describe('server tool context', () => {
  test('every status, logs and reset tool call names the kubeconfig and context', async () => {
    await seedState();
    await seedKubeconfig();
    const calls: string[][] = [];
    const run = (argv: string[]) => {
      calls.push(argv);
      if (argv[0] === 'docker' && argv[1] === 'inspect') {
        return Promise.resolve(response(runningServer(argv)));
      }
      if (argv.includes(helmImage) && argv.includes('list')) {
        return Promise.resolve(
          response({ stdout: JSON.stringify([{ name: 'malm', revision: 1, status: 'deployed' }]) }),
        );
      }
      if (argv.includes(kubectlImage) && argv.some((arg) => arg.startsWith('jsonpath='))) {
        return Promise.resolve(response({ stdout: `${apiImageRepository}:${contentTag}` }));
      }
      if (argv.includes(kubectlImage) && argv.includes('get') && argv.includes('deployment')) {
        return Promise.resolve(
          response({
            stdout: JSON.stringify({
              spec: {
                template: {
                  spec: {
                    containers: [
                      {
                        env: [
                          { name: 'CONTROLLER_NAMESPACE', value: 'malm-trials' },
                          { name: 'CONTROLLER_REHEARSAL', value: '0' },
                        ],
                      },
                    ],
                  },
                },
              },
            }),
          }),
        );
      }
      if (argv.includes(kubectlImage) && argv.includes('get') && argv.includes('pods')) {
        return Promise.resolve(
          response({
            stdout: JSON.stringify({
              items: [{ metadata: { name: `runtime-${'a'.repeat(32)}` } }],
            }),
          }),
        );
      }
      if (argv.includes(kubectlImage) && argv.includes('get') && argv.includes('secret')) {
        return Promise.resolve(response({ stdout: '' }));
      }
      if (argv.includes(kubectlImage)) {
        return Promise.resolve(response({ stdout: `${adminLine}\n` }));
      }
      return Promise.resolve(response(defaultRespond(argv)));
    };
    await serverStatus({ run, probe: () => Promise.resolve(200) });
    await serverLogs(
      'api',
      undefined,
      {},
      {
        run,
        stream: (argv) => {
          calls.push(argv);
          return Promise.resolve(0);
        },
      },
    );
    await serverLogs(
      'trial',
      'a'.repeat(32),
      {},
      {
        run,
        stream: (argv) => {
          calls.push(argv);
          return Promise.resolve(0);
        },
        write: () => undefined,
      },
    );
    await serverReset({ yes: true }, { run });

    const tools = calls.filter((argv) => argv.includes(helmImage) || argv.includes(kubectlImage));
    expect(tools.length).toBeGreaterThan(0);
    for (const argv of tools) {
      expect(argv.includes('--kubeconfig')).toBe(true);
      expect(argv[argv.indexOf('--kubeconfig') + 1]).toBe('/kubeconfig');
      const contextFlag = argv.includes('--kube-context') ? '--kube-context' : '--context';
      expect(argv.includes(contextFlag)).toBe(true);
      expect(argv[argv.indexOf(contextFlag) + 1]).toBe('k3d-malm');
    }
  });
});

describe('stream process', () => {
  const fakeChild = () => Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
  const spawnWith = (child: ReturnType<typeof fakeChild>) => () => child;

  test('forwards SIGINT and SIGTERM to the child and treats the interrupt as a clean stop', async () => {
    const child = fakeChild();
    const signals = new EventEmitter();
    const promise = streamProcess(['docker', 'run'], {
      spawn: spawnWith(child),
      signals,
    });
    signals.emit('SIGINT');
    expect(child.kill).toHaveBeenCalledWith('SIGINT');
    signals.emit('SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    // Docker often forwards the interrupt and exits 130 instead of dying by signal.
    child.emit('close', 130, null);
    await expect(promise).resolves.toBe(0);
  });

  test('removes the signal listeners and returns a normal exit code', async () => {
    const child = fakeChild();
    const signals = new EventEmitter();
    const promise = streamProcess(['docker', 'run'], {
      spawn: spawnWith(child),
      signals,
    });
    expect(signals.listenerCount('SIGINT')).toBe(1);
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    child.emit('close', 3, null);
    await expect(promise).resolves.toBe(3);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('tool output', () => {
  test('prints phase lines on stderr only in human mode', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    printProgress('human', 'Preflight');
    expect(stderr).toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    stderr.mockClear();
    printProgress('json', 'Preflight');
    expect(stderr).not.toHaveBeenCalled();
  });

  test('keeps a bounded stderr tail and redacts secrets', () => {
    const lines = Array.from({ length: 50 }, (_, index) => `line ${String(index)}`);
    lines.push('token=private-value');
    const redacted = redactToolOutput(`${lines.join('\n')}\n`);
    expect(redacted.split('\n')).toHaveLength(40);
    expect(redacted).not.toContain('private-value');
    expect(redacted).toContain('token=[redacted]');
    expect(redacted).toContain('line 49');
  });
});
