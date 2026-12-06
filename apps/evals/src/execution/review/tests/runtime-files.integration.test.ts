import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { readReviewerLogs } from '../read-reviewer-logs.ts';
import { executeReview } from '../execute-review.ts';

test('host log capture rejects reviewer symlinks, special files and oversized bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-untrusted-output-'));
  try {
    const review = join(root, 'review');
    await mkdir(join(review, 'logs'), { recursive: true });
    await writeFile(join(root, 'private.txt'), 'host-only sentinel');
    await writeFile(join(review, 'logs/session.jsonl'), '{"event":"read evidence"}');
    expect(await readReviewerLogs(review)).toStrictEqual(['{"event":"read evidence"}']);
    await symlink(join(root, 'private.txt'), join(review, 'logs/host.txt'));
    await expect(readReviewerLogs(review)).rejects.toThrow(/unsafe|outside/u);
    await rm(join(review, 'logs'), { recursive: true });
    await symlink(root, join(review, 'logs'));
    await expect(readReviewerLogs(review)).rejects.toThrow(/regular directory/u);
    await rm(join(review, 'logs'));
    await mkdir(join(review, 'logs'));
    await writeFile(join(review, 'logs/oversized.txt'), Buffer.alloc(16 * 1024 * 1024 + 1));
    await expect(readReviewerLogs(review)).rejects.toThrow(/budget/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32').each(['reviewer', 'proxy', 'network', 'preparation'])(
  '%s cleanup failure blocks fallback without launching real containers',
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), 'review-cleanup-'));
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('PATH', `${root}:${process.env['PATH'] ?? ''}`);
    try {
      const commands = join(root, 'commands.jsonl');
      await writeFile(
        join(root, 'docker'),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(commands)}, args.join(' ') + '\\n');
const failure = ${JSON.stringify(failure)};
const reviewer = args.some(arg => arg.startsWith('malm-reviewer-'));
const proxy = args.some(arg => arg.startsWith('malm-review-proxy-'));
if (failure === 'reviewer' && reviewer && ['wait', 'stop', 'rm'].includes(args[0])) process.exit(1);
if (failure === 'proxy' && proxy && args[0] === 'rm') process.exit(1);
if (failure === 'network' && args[0] === 'network' && args[1] === 'rm') process.exit(1);
if (failure === 'preparation' && proxy && ['start', 'rm'].includes(args[0])) process.exit(1);
if (args[0] === 'wait') process.stdout.write('0\\n');
if (args[0] === 'logs') process.stdout.write(JSON.stringify({status:'completed', output:'{}', usage:{}, logs:[], error:null}));
`,
      );
      await chmod(join(root, 'docker'), 0o700);
      const result = await executeReview({
        reviewer: {
          kind: 'opencode',
          model: 'deepseek/deepseek-v4-pro',
          auth: { kind: 'api-key', key_env: 'TEST_KEY' },
        },
        runtime: { image_id: 'fixture', client_version: 'test', rewardkit_version: '0.2.3' },
        snapshot: root,
        credential: 'fixture-only',
        prompt: 'Controlled cleanup failure.',
        schema: { type: 'object' },
      });
      const calls = (await readFile(commands, 'utf8')).trim().split('\n');
      expect({
        status: result.status,
        retryable: result.retryable,
        cleanupFailure: result.error?.includes('cleanup'),
        secretRetained: JSON.stringify(result).includes('fixture-only'),
        proxyRemovalAttempted: calls.some((call) =>
          call.startsWith('rm --force malm-review-proxy-'),
        ),
      }).toStrictEqual({
        status: 'error',
        retryable: false,
        cleanupFailure: true,
        secretRetained: false,
        proxyRemovalAttempted: true,
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
