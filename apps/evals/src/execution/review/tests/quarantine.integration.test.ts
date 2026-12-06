import { execFile } from 'node:child_process';
import { v4 as randomUUID } from 'uuid';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { executeReview } from '../execute-review.ts';
import type { ReviewExecutionInput } from '../review-runtime.schema.ts';

const execute = promisify(execFile);
const image = process.env['MALM_JUDGE_TEST_IMAGE'];

test.skipIf(!image)(
  'an unconfirmed API-key reviewer stop preserves its recovery state',
  async () => {
    expect.assert(image);
    const root = await mkdtemp(join(tmpdir(), 'review-quarantine-'));
    const fixtureImage = `malm-review-quarantine:${randomUUID()}`;
    const baseImage = `${fixtureImage}-base`;
    const originalPath = process.env['PATH'];
    const originalTemporary = process.env['TMPDIR'];
    const docker = (await execute('which', ['docker'])).stdout.trim();
    let container = '';
    let network = '';
    let scratch = '';
    try {
      process.env['TMPDIR'] = root;
      await writeFile(
        join(root, 'adapter.py'),
        `import json, time, sys
from pathlib import Path
if json.loads(Path('/request/request.json').read_text())['prompt'] == 'Exit137': sys.exit(137)
time.sleep(120)
`,
      );
      await execute(docker, ['tag', image, baseImage]);
      await writeFile(
        join(root, 'Dockerfile'),
        `FROM ${baseImage}\nCOPY adapter.py /opt/malm/review-adapter.py\n`,
      );
      await execute(docker, ['build', '--tag', fixtureImage, root]);
      await mkdir(join(root, 'bin'));
      const wrapper = join(root, 'bin/docker');
      await writeFile(
        wrapper,
        `#!${process.execPath}
const {execFileSync}=require('node:child_process');
const args=process.argv.slice(2);
if (!require('node:fs').existsSync(${JSON.stringify(join(root, 'normal-docker'))}) && ['wait','stop'].includes(args[0]) && args.some(value=>value.startsWith('malm-reviewer-'))) process.exit(1);
try { process.stdout.write(execFileSync(${JSON.stringify(docker)},args,{env:process.env})); }
catch(error) { process.stderr.write(error.stderr??''); process.exit(error.status??1); }
`,
      );
      await chmod(wrapper, 0o700);
      process.env['PATH'] = `${join(root, 'bin')}:${originalPath ?? ''}`;
      const input: ReviewExecutionInput = {
        reviewer: {
          kind: 'codex',
          model: 'fixture',
          auth: { kind: 'api-key', key_env: 'FIXTURE_KEY' },
        },
        runtime: { image_id: fixtureImage, client_version: 'fixture', rewardkit_version: '0.2.3' },
        snapshot: root,
        credential: 'private-api-key',
        prompt: 'Fixture only',
        schema: { type: 'object' },
      };
      const result = await executeReview(input);
      container = result.error?.match(/container (malm-reviewer-[\w-]+)/u)?.[1] ?? '';
      scratch = result.error?.match(/scratch directory (\S+) and container/u)?.[1] ?? '';
      expect.assert(container && scratch);
      expect({
        status: result.status,
        retryable: result.retryable,
        output: result.output,
        usage: result.usage,
        logs: result.logs,
      }).toStrictEqual({
        status: 'error',
        retryable: false,
        output: '',
        usage: {},
        logs: [],
      });
      expect(
        (
          await execute(docker, ['inspect', '--format', '{{.State.Running}}', container])
        ).stdout.trim(),
      ).toStrictEqual('true');
      expect.assert((await stat(scratch)).isDirectory());
      network = (
        await execute(docker, [
          'inspect',
          '--format',
          '{{range $name, $value := .NetworkSettings.Networks}}{{$name}}{{end}}',
          container,
        ])
      ).stdout.trim();
      expect(
        (
          await execute(docker, ['network', 'inspect', '--format', '{{len .Containers}}', network])
        ).stdout.trim(),
      ).toStrictEqual('1');
      await execute(docker, ['rm', '--force', container]);
      container = '';
      await execute(docker, ['network', 'rm', network]);
      network = '';
      await rm(scratch, { recursive: true, force: true });
      await writeFile(join(root, 'normal-docker'), 'yes');
      const interrupted = await executeReview({ ...input, prompt: 'Exit137' });
      expect({
        status: interrupted.status,
        retryable: interrupted.retryable,
        output: interrupted.output,
        usage: interrupted.usage,
        logs: interrupted.logs,
      }).toStrictEqual({
        status: 'error',
        retryable: undefined,
        output: '',
        usage: {},
        logs: [''],
      });
      expect(interrupted.error ?? '').toMatch(/adapter exited unsuccessfully/u);
    } finally {
      process.env['PATH'] = originalPath;
      if (originalTemporary === undefined) {
        delete process.env['TMPDIR'];
      } else {
        process.env['TMPDIR'] = originalTemporary;
      }
      if (container) {
        await execute(docker, ['rm', '--force', container]);
      }
      if (network) {
        await execute(docker, ['network', 'rm', network]);
      }
      await execute(docker, ['image', 'rm', fixtureImage]).catch(() => undefined);
      await execute(docker, ['image', 'rm', baseImage]).catch(() => undefined);
      for (const directory of [scratch, root].filter(Boolean)) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
  90000,
);
