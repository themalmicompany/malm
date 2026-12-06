import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evalScenarioSchema } from '@malm/eval-contracts';
import { gradeTrial } from '../grade-trial.ts';
import { gradingObservationsSchema } from '../../evidence/observations.schema.ts';
import { cliInvocationSchema } from '../../evidence/cli-recorder/invocation.schema.ts';
import { readCliInvocations } from '../../evidence/cli-recorder/read-cli-invocations.ts';

const writeJson = async (root: string, file: string, value: object) => {
  await mkdir(join(root, file, '..'), { recursive: true });
  await writeFile(join(root, file), JSON.stringify(value));
};

test('CLI reader retains start and completion from recorder metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-cli-sequence-'));
  const id = '00000000-0000-4000-8000-000000000001';
  const metadataPath = `cli/${id}.json`;
  try {
    await writeJson(root, metadataPath, {
      id,
      command: ['example', 'init'],
      cwd: '/work',
      started_at: '2026-10-03T12:00:00.000Z',
      finished_at: '2026-10-03T12:00:01.000Z',
      ordering: { started: 10, completed: 20 },
      pid: 1,
      exit_code: 0,
      signal: null,
      error: null,
    });
    await writeFile(join(root, `cli/${id}.stdout`), 'ok');
    await writeFile(join(root, `cli/${id}.stderr`), '');
    const observations = await readCliInvocations(root, 'cli', 'example', false);
    expect(observations?.calls.map((call) => call.ordering)).toStrictEqual([
      [
        {
          scope: 'cli',
          basis: 'clock',
          started: 10,
          completed: 20,
          evidence: [{ path: metadataPath }],
        },
      ],
    ]);

    const nextId = '00000000-0000-4000-8000-000000000002';
    await writeJson(root, `cli/${nextId}.json`, {
      id: nextId,
      command: ['example', 'execute'],
      cwd: '/work',
      started_at: '2026-10-03T11:00:00Z',
      finished_at: '2026-10-03T11:00:01Z',
      ordering: { started: 30, completed: 40 },
      pid: 2,
      exit_code: 0,
      signal: null,
      error: null,
    });
    await writeFile(join(root, `cli/${nextId}.stdout`), 'ok');
    await writeFile(join(root, `cli/${nextId}.stderr`), '');
    const collected = await readCliInvocations(root, 'cli', 'example', false);
    const scenario = evalScenarioSchema.parse({
      id: 'cli',
      prompt: 'Initialize and execute.',
      requirements: [
        {
          id: 'init',
          kind: 'cli',
          match: { any_of: [{ prefix: ['example', 'init'] }] },
          expect: { exit_code: 0 },
        },
        {
          id: 'execute',
          kind: 'cli',
          match: { any_of: [{ prefix: ['example', 'execute'] }] },
          expect: { exit_code: 0 },
        },
        { id: 'order', kind: 'sequence', steps: ['init', 'execute'] },
      ],
    });
    const result = gradeTrial(
      'run',
      'trial',
      scenario,
      gradingObservationsSchema.parse({
        shell: [],
        cli: collected?.calls,
        mcp: [],
        files: [],
        call_coverage: collected?.coverage,
        call_count_evidence: [{ path: 'cli' }],
        limitations: [],
      }),
    );
    expect(result.grade.checks.findings.at(-1)?.observation).toStrictEqual({
      steps: ['init', 'execute'],
      matched_calls: [
        { requirement_id: 'init', kind: 'cli', call_id: id },
        { requirement_id: 'execute', kind: 'cli', call_id: nextId },
      ],
      blocked_step: null,
    });
    expect(result.result).toStrictEqual('passed');
    const legacy = cliInvocationSchema.parse(
      JSON.parse(await readFile(join(root, metadataPath), 'utf8')),
    );
    delete legacy.ordering;
    await writeJson(root, metadataPath, legacy);
    const older = await readCliInvocations(root, 'cli', 'example', false);
    const oldResult = gradeTrial(
      'run',
      'trial',
      scenario,
      gradingObservationsSchema.parse({
        shell: [],
        cli: older?.calls,
        mcp: [],
        files: [],
        call_coverage: older?.coverage,
        call_count_evidence: [{ path: 'cli' }],
        limitations: [],
      }),
    );
    expect(oldResult.result).toStrictEqual('ungradable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'actual CLI recorder emits usable sequence evidence in Docker',
  {
    skip: !process.env['MALM_CLI_RECORDER_TEST_IMAGE'],
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'malm-recorder-integration-'));
    try {
      await mkdir(join(root, 'bin'));
      await mkdir(join(root, 'logs'));
      const executable = join(root, 'bin/example');
      await writeFile(
        executable,
        await readFile(new URL('../../evidence/cli-recorder/cli-recorder.ts', import.meta.url)),
      );
      await writeFile(
        join(root, 'bin/.malm-real-example'),
        '#!/bin/sh\nsleep 0.05\nif [ "$1" = fail ]; then printf "ERR_BUILD\\n" >&2; exit 1; fi\nprintf \'{"phase":"%s"}\\n\' "$1"\n',
      );
      await chmod(executable, 0o755);
      await chmod(join(root, 'bin/.malm-real-example'), 0o755);
      const { stdout, stderr } = await promisify(execFile)('docker', [
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '0',
        '--entrypoint',
        'sh',
        '-v',
        `${join(root, 'bin')}:/smoke:ro`,
        '-v',
        `${join(root, 'logs')}:/logs/agent/cli-invocations`,
        process.env['MALM_CLI_RECORDER_TEST_IMAGE'] ?? '',
        '-c',
        '/smoke/example init && /smoke/example execute && { /smoke/example fail; test "$?" -eq 1; }',
      ]);
      expect(stdout).toStrictEqual('{"phase":"init"}\n{"phase":"execute"}\n');
      expect(stderr).toStrictEqual('ERR_BUILD\n');
      const recorded = await readCliInvocations(root, 'logs', 'example', false);
      const logScenario = evalScenarioSchema.parse({
        id: 'logs',
        prompt: 'Retrieve the failed build log.',
        requirements: [
          {
            id: 'build-log',
            kind: 'cli',
            match: { any_of: [{ prefix: ['example', 'fail'] }] },
            expect: { output_contains: ['ERR_BUILD'] },
          },
        ],
      });
      const logResult = gradeTrial(
        'run',
        'trial',
        logScenario,
        gradingObservationsSchema.parse({
          shell: [],
          cli: recorded?.calls,
          mcp: [],
          files: [],
          call_coverage: recorded?.coverage,
          call_count_evidence: [],
          limitations: [],
        }),
      );
      expect(logResult.result).toStrictEqual('passed');
      const requirements = ['init', 'execute'].map((id) => ({
        id,
        kind: 'cli' as const,
        match: { any_of: [{ prefix: ['example', id] }] },
        expect: { exit_code: 0, output: [{ kind: 'equals', path: ['phase'], value: id }] },
      }));
      for (const [steps, missing, expected] of [
        [['init', 'execute'], false, 'passed'],
        [['execute', 'init'], false, 'failed'],
        [['init', 'execute'], true, 'ungradable'],
      ] as const) {
        const scenario = evalScenarioSchema.parse({
          id: 'recorder',
          prompt: 'Initialize and execute.',
          requirements: [...requirements, { id: 'sequence', kind: 'sequence', steps }],
        });
        const result = gradeTrial(
          'run',
          'trial',
          scenario,
          gradingObservationsSchema.parse({
            shell: [],
            cli: missing
              ? recorded?.calls.map((call) => ({ ...call, ordering: undefined }))
              : recorded?.calls,
            mcp: [],
            files: [],
            call_coverage: recorded?.coverage,
            limitations: [],
            call_count_evidence: [],
          }),
        );
        expect(result.result).toStrictEqual(expected);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
