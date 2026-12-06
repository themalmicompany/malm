import { expect, test } from 'vitest';
import { preparationOptionsSchema } from '../../prepare.schema.ts';
import { containerSpecification, parseContainerArguments } from './arguments.ts';
import { containerHostSchema, imageInspectionSchema } from './containers.schema.ts';

test('offline readiness has private bounded recorder storage and a read-only root', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const preparation = preparationOptionsSchema.parse({
    directory: '/var/lib/malm/work/preparation',
    owner: {
      org_id: id,
      evaluation_id: id,
      execution_id: id,
      request_id: id,
      owner_epoch: 1,
      config_sha256: 'a'.repeat(64),
      input_sha256: 'b'.repeat(64),
    },
    resources: {
      concurrency: 1,
      cpu_millis: 1000,
      memory_mib: 3072,
      disk_mib: 8192,
      pids: 160,
      timeout_seconds: 1200,
      model_calls: 0,
      model_tokens: 0,
    },
  });
  const image = imageInspectionSchema.parse({
    Id: `sha256:${'c'.repeat(64)}`,
    Os: 'linux',
    Architecture: 'amd64',
    Config: { User: 'malm', WorkingDir: '/workspace' },
  });
  const { spec } = await containerSpecification(
    preparation,
    'offline-readiness',
    id,
    parseContainerArguments([
      'run',
      '--rm',
      '--network',
      'none',
      image.Id,
      'malm-proof',
      '--version',
    ]),
    image,
  );
  expect.assert(spec !== null && typeof spec === 'object' && !Array.isArray(spec));
  const host = containerHostSchema.parse(spec['HostConfig']);
  expect(host).toStrictEqual({
    AutoRemove: false,
    Privileged: false,
    RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    NetworkMode: 'none',
    Memory: 2684354560,
    MemorySwap: 2684354560,
    NanoCpus: 1000000000,
    PidsLimit: 160,
    CapDrop: ['ALL'],
    CapAdd: [],
    SecurityOpt: ['no-new-privileges:true'],
    CgroupParent: 'malmprep11111111111141118111111111111111e1.slice',
    CgroupnsMode: 'private',
    ReadonlyRootfs: true,
    Tmpfs: {
      '/tmp': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=1777',
      '/home/malm': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=0700,uid=1000,gid=1000',
      '/workspace': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=0700,uid=1000,gid=1000',
      '/logs/agent': 'rw,nosuid,nodev,size=67108864,nr_inodes=4096,mode=0700,uid=1000,gid=1000',
    },
    PidMode: '',
    IpcMode: 'private',
    UTSMode: '',
    UsernsMode: '',
    Binds: [],
    PublishAllPorts: false,
    Devices: [],
    DeviceRequests: [],
    LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
  });
});

test('preparation never accepts a tool-specific bridge exception', () => {
  expect(() =>
    parseContainerArguments(['run', '--network', 'bridge', 'image', 'arbitrary-tool', 'check']),
  ).toThrow();
});
