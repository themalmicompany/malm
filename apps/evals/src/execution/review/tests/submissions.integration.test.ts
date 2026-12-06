import { execFile } from 'node:child_process';
import { v4 as randomUUID } from 'uuid';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { executeReview } from '../execute-review.ts';

const execute = promisify(execFile);
const image = process.env['MALM_JUDGE_TEST_IMAGE'];

test.skipIf(!image)(
  'one native container publishes an early criterion and rejects symlink submissions',
  async () => {
    expect.assert(image);
    const directory = await mkdtemp(join(tmpdir(), 'review-native-submissions-'));
    const fixtureImage = `malm-review-submissions:${randomUUID()}`;
    const base = `${fixtureImage}-base`;
    try {
      await execute('docker', ['tag', image, base]);
      await writeFile(
        join(directory, 'Dockerfile'),
        `FROM ${base}\nCOPY adapter.py /opt/malm/review-adapter.py\n`,
      );
      await writeFile(
        join(directory, 'adapter.py'),
        `import json, pathlib, time
r = json.loads(pathlib.Path('/request/request.json').read_text())
assert 'timeout_seconds' not in r and 'startup_timeout_seconds' not in r
p = pathlib.Path('/review/submission-0.json')
if r['prompt'] == 'unsafe':
    p.symlink_to('/etc/passwd')
else:
    temporary = p.with_suffix('.pending')
    temporary.write_text('FIRST COMPLETE RESULT')
    temporary.replace(p)
if r['prompt'] == 'complete':
    second = pathlib.Path('/review/submission-1.json')
    pending = second.with_suffix('.pending')
    pending.write_text('SECOND COMPLETE RESULT')
    pending.replace(second)
elif r['prompt'] == 'partial':
    for _ in range(200):
        if pathlib.Path('/review/observed').exists():
            break
        time.sleep(0.05)
else:
    time.sleep(1)
print(json.dumps({'status':'timed_out','output':'','usage':{'requests':1},'logs':[],'error':'Controlled later timeout'}))
`,
      );
      await execute('docker', ['build', '--tag', fixtureImage, directory]);
      for (const prompt of ['complete', 'partial', 'unsafe']) {
        const submitted: Array<{ index: number; output: string }> = [];
        const executionId = randomUUID();
        const result = await executeReview({
          runId: executionId,
          reviewer: {
            kind: 'opencode',
            model: 'deepseek/deepseek-v4-pro',
            auth: { kind: 'api-key', key_env: 'TEST_KEY' },
          },
          runtime: {
            image_id: fixtureImage,
            client_version: 'fixture',
            rewardkit_version: '0.2.3',
          },
          snapshot: directory,
          credential: 'controlled-unused-fixture',
          prompt,
          schema: { type: 'object' },
          submissions: {
            count: 2,
            schema: { type: 'object' },
            onSubmission: async (index, output) => {
              if (prompt === 'partial') {
                const active = await execute('docker', [
                  'ps',
                  '--filter',
                  `label=com.malm.evaluation-run=${executionId}`,
                  '--format',
                  '{{.Names}}',
                ]);
                expect(active.stdout.trim().split('\n').filter(Boolean).length).toStrictEqual(1);
                await execute('docker', [
                  'exec',
                  active.stdout.trim(),
                  'touch',
                  '/review/observed',
                ]);
              }
              submitted.push({ index, output });
            },
          },
        });
        // Criteria are published independently, so a poll can see submission-1 before submission-0.
        submitted.sort((left, right) => left.index - right.index);
        expect({ status: result.status, submitted }).toStrictEqual(
          prompt === 'unsafe'
            ? { status: 'error', submitted: [] }
            : {
                status: 'timed_out',
                submitted:
                  prompt === 'complete'
                    ? [
                        { index: 0, output: 'FIRST COMPLETE RESULT' },
                        { index: 1, output: 'SECOND COMPLETE RESULT' },
                      ]
                    : [{ index: 0, output: 'FIRST COMPLETE RESULT' }],
              },
        );
        const remaining = await execute('docker', [
          'ps',
          '--filter',
          `label=com.malm.evaluation-run=${executionId}`,
          '--format',
          '{{.Names}}',
        ]);
        expect(remaining.stdout).toStrictEqual('');
      }
    } finally {
      await execute('docker', ['image', 'rm', fixtureImage, base]).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  },
  120000,
);
