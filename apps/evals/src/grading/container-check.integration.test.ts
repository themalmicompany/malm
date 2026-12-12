import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import {
  gradeSchema,
  evalConfigSchema,
  evalScenarioSchema,
  preparedEvalCandidateSchema,
  runRecordSchema,
  trialRecordSchema,
} from '@malm/eval-contracts';
import { readGradingEvidence } from '../evidence/read-grade-evidence.ts';
import { gradeTrial } from './grade-trial.ts';

const execute = promisify(execFile);
const repositoryRoot = join(import.meta.dirname, '../../../..');
// The same digest-pinned Node base the trial runtime uses, pulled through the
// same mirror as apps/api/Dockerfile.
const baseImage =
  'mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb';
const report = '{"report":"ready"}\n';

// Opt in explicitly: the trial's evidence must come from a real container, and a
// fresh clone with Docker but no network must skip. The first run pulls the base.
const skip = process.env['MALM_GRADING_CONTAINER_TEST'] !== '1';

/**
 * Run as the invoking user so recorder files written with 0600 stay readable and
 * the temp directory stays removable on Linux. Assumes a rootful Docker daemon,
 * which maps the container uid to the host uid.
 */
const hostUser = (() => {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid !== undefined && gid !== undefined ? `${String(uid)}:${String(gid)}` : undefined;
})();

const writeJson = async (directory: string, name: string, value: object) => {
  await writeFile(join(directory, name), JSON.stringify(value));
};

const writeDockerContext = async (context: string) => {
  // Run the product's own recorder, not a hand-written record. Its only runtime
  // import is uuid's v4; the shim keeps the image build free of npm.
  await writeFile(
    join(context, 'example'),
    await readFile(join(repositoryRoot, 'apps/evals/src/evidence/cli-recorder/cli-recorder.ts')),
    { mode: 0o755 },
  );
  await writeFile(
    join(context, '.malm-real-example'),
    '#!/bin/sh\nif [ "$1" = fail ]; then printf "REPORT_NOT_WRITTEN\\n" >&2; exit 1; fi\nprintf \'{"report":"ready"}\\n\'\n',
    { mode: 0o755 },
  );
  await mkdir(join(context, 'node_modules/uuid'), { recursive: true });
  await writeFile(
    join(context, 'node_modules/uuid/package.json'),
    JSON.stringify({
      name: 'uuid',
      version: '14.0.3',
      type: 'module',
      exports: { '.': { import: './index.js' } },
    }),
  );
  await writeFile(
    join(context, 'node_modules/uuid/index.js'),
    'export const v4 = () => globalThis.crypto.randomUUID();\n',
  );
  await writeFile(
    join(context, 'Dockerfile'),
    [
      `FROM ${baseImage}`,
      'COPY example /opt/malm/example',
      'COPY .malm-real-example /opt/malm/.malm-real-example',
      'COPY node_modules /opt/malm/node_modules',
      'RUN chmod 755 /opt/malm/example /opt/malm/.malm-real-example',
      'RUN mkdir -p /logs/agent /workspace/outputs',
      '',
    ].join('\n'),
  );
};

test(
  'deterministic cli, mcp and file checks grade container evidence without a model (requires Docker)',
  { skip, timeout: 5 * 60_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'malm-grading-container-'));
    const image = `malm-grading-check:${randomUUID()}`;
    const container = `malm-grading-check-${randomUUID()}`;
    try {
      const context = join(root, 'context');
      const recorded = join(root, 'logs');
      const outputs = join(root, 'outputs');
      await Promise.all([
        mkdir(context),
        mkdir(recorded),
        mkdir(outputs),
        mkdir(join(root, 'harbor/steps/task/agent'), { recursive: true }),
      ]);
      await writeDockerContext(context);
      // Build a tiny image on the product's pinned Node base instead of requiring
      // an image variable, so a fresh clone with Docker needs no extra setup.
      await execute(
        'docker',
        ['build', '--tag', image, '--file', join(context, 'Dockerfile'), context],
        {
          maxBuffer: 8 * 1024 ** 2,
          timeout: 180_000,
        },
      );
      await execute(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          container,
          '--network',
          'none',
          ...(hostUser ? ['--user', hostUser] : []),
          '--entrypoint',
          'sh',
          '-v',
          `${recorded}:/logs/agent/cli-invocations`,
          '-v',
          `${outputs}:/workspace/outputs`,
          image,
          '-c',
          [
            'cd /workspace',
            '/opt/malm/example fail; test "$?" -eq 1',
            `printf '${report.replace(/\n$/u, '\\n')}' > /workspace/outputs/report.json`,
            '',
          ].join('\n'),
        ],
        { maxBuffer: 8 * 1024 ** 2, timeout: 60_000 },
      );

      const harbor = join(root, 'harbor');
      const agent = join(harbor, 'steps/task/agent');
      const artifacts = join(harbor, 'steps/task/artifacts');
      await cp(recorded, join(agent, 'cli-invocations'), { recursive: true });
      await mkdir(join(artifacts, 'outputs'), { recursive: true });
      await cp(join(outputs, 'report.json'), join(artifacts, 'outputs/report.json'));
      await writeJson(artifacts, 'manifest.json', [
        {
          source: '/workspace/outputs',
          destination: 'artifacts/outputs',
          type: 'directory',
          status: 'ok',
          service: 'main',
        },
      ]);
      await writeJson(agent, 'trajectory.json', {
        schema_version: '1',
        session_id: 'grading-container',
        steps: [
          {
            step_id: 1,
            source: 'agent',
            tool_calls: [
              {
                tool_call_id: 'lookup-1',
                function_name: 'mcp__inventory__lookup',
                arguments: { sku: 'MALM-1' },
              },
            ],
            observation: {
              results: [{ source_call_id: 'lookup-1', content: 'unknown', extra: {} }],
            },
          },
        ],
      });

      const invocations = (await readdir(join(agent, 'cli-invocations'))).filter((name) =>
        name.endsWith('.json'),
      );
      expect(invocations).toHaveLength(1);
      const invocation = invocations[0];
      if (!invocation) {
        throw new Error('The recorder did not retain an invocation.');
      }
      const invocationPath = `harbor/steps/task/agent/cli-invocations/${invocation}`;
      const reportBytes = await readFile(join(artifacts, 'outputs/report.json'));
      const reportSha256 = createHash('sha256').update(reportBytes).digest('hex');
      const trajectoryPath = 'harbor/steps/task/agent/trajectory.json';
      const manifestPath = 'harbor/steps/task/artifacts/manifest.json';
      const scenario = evalScenarioSchema.parse({
        id: 'grading-container',
        prompt: 'Write and inspect the report.',
        requirements: [
          {
            id: 'cli-exit-fails',
            kind: 'cli',
            match: { any_of: [{ prefix: ['example', 'fail'] }] },
            expect: { exit_code: 0 },
          },
          {
            id: 'cli-output-succeeds',
            kind: 'cli',
            match: { any_of: [{ prefix: ['example', 'fail'] }] },
            expect: { output_contains: ['REPORT_NOT_WRITTEN'] },
          },
          {
            id: 'lookup-ungradable',
            kind: 'mcp',
            match: { tool: 'lookup' },
            expect: { success: true },
          },
          {
            id: 'report-exists',
            kind: 'file',
            path: '/workspace/outputs/report.json',
            expect: { exists: true, nonempty: true },
          },
        ],
      });
      const config = evalConfigSchema.parse({
        name: 'Grading container',
        evaluation_id: 'grading-container',
        company: {
          id: 'malm',
          name: 'Malm',
          logo_url: 'https://example.com/logo.png',
          product: { id: 'malm', name: 'Malm' },
        },
        source: { kind: 'npm', package: 'grading-fixture', version: '1.0.0' },
        interface: { kind: 'plugin', commands: ['example'] },
        agents: [
          {
            kind: 'claude',
            model: 'claude-fixture',
            auth: { kind: 'api-key', key_env: 'GRADING_KEY' },
          },
        ],
        env: { GRADING_KEY: { kind: 'env', from_env: 'GRADING_KEY' } },
        settings: { repetitions: 1, concurrency: 1 },
        scenarios: [scenario],
      });
      const candidate = preparedEvalCandidateSchema.parse({
        kind: 'plugin',
        identity: { name: 'grading-fixture' },
        source: { kind: 'npm', package: 'grading-fixture', version: '1.0.0' },
        runtime: {
          kind: 'docker',
          image,
          image_id: `sha256:${'a'.repeat(64)}`,
          platform: process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64',
          agent_installations: ['claude'],
          working_directory: '/workspace',
        },
        format: 'agent-plugins',
        root: '/plugin',
        inspection: { kind: 'plugin', skills: [], mcp_servers: ['inventory'], extensions: [] },
      });
      const run = runRecordSchema.parse({
        execution_id: 'grading-container-run',
        grading_policy: 'independent-v1',
        evaluation_id: config.evaluation_id,
        status: 'completed',
        created_at: '2026-11-26T12:00:00.000Z',
        config,
        candidate,
        harbor_directory: harbor,
      });
      const trial = trialRecordSchema.parse({
        trial_id: 'scenario-0-coding-agent-0-repeat-1',
        execution_id: run.execution_id,
        scenario_id: scenario.id,
        coding_agent_index: 0,
        repetition: 1,
        status: 'completed',
        harbor_directory: harbor,
      });

      const graded = gradeTrial(
        run.execution_id,
        trial.trial_id,
        scenario,
        await readGradingEvidence(root, run, trial),
      );

      expect(gradeSchema.parse(graded.grade)).toStrictEqual(graded.grade);
      expect(graded.grade.basis).toBeUndefined();
      expect(graded.result).toBe('failed');
      const cliEvidence = [
        { path: invocationPath },
        { path: invocationPath.replace(/\.json$/u, '.stdout') },
        { path: invocationPath.replace(/\.json$/u, '.stderr') },
      ];
      const gradeId: unknown = expect.any(String);
      const createdAt: unknown = expect.any(String);
      const cliObservation = {
        command: ['example', 'fail'],
        shell_call_id: null,
        execution: { status: 'known' },
        exit_code: 1,
        exit_attribution: { status: 'known' },
        output: '',
        output_attribution: { status: 'known' },
      };
      expect(graded.grade).toStrictEqual({
        grade_id: gradeId,
        execution_id: 'grading-container-run',
        trial_id: 'scenario-0-coding-agent-0-repeat-1',
        created_at: createdAt,
        grader: { name: 'configured-interface-checks', version: '2.1.0' },
        grading_policy: 'independent-v1',
        reviews: [],
        checks: {
          requirements: scenario.requirements,
          findings: [
            {
              requirement_id: 'cli-exit-fails',
              observation: {
                attempts: [
                  {
                    verdict: 'fail',
                    observation: cliObservation,
                    explanation: 'Expected exit 0; recorded 1.',
                  },
                ],
                observed_commands: [],
              },
              explanation:
                'Every matching invocation in the complete retained call evidence failed at least one expectation.',
              evidence: cliEvidence,
              verdict: 'fail',
            },
            {
              requirement_id: 'cli-output-succeeds',
              observation: {
                attempts: [
                  {
                    verdict: 'pass',
                    observation: cliObservation,
                    explanation: 'Expected output to contain "REPORT_NOT_WRITTEN".',
                  },
                ],
                observed_commands: [],
              },
              explanation:
                'Matching attempt 1 of 1 satisfies every expectation. Other attempts remain visible and count toward effort.',
              evidence: cliEvidence,
              verdict: 'pass',
            },
            {
              requirement_id: 'lookup-ungradable',
              observation: {
                attempts: [
                  {
                    verdict: 'ungradable',
                    observation: {
                      call_id: 'lookup-1',
                      server: 'inventory',
                      tool: 'lookup',
                      arguments: { sku: 'MALM-1' },
                      success: null,
                      output: null,
                    },
                    explanation: 'Tool success/error status was not captured.',
                  },
                ],
                observed_calls: [],
              },
              explanation:
                'No confirmed passing call; missing or ambiguous evidence could change this result.',
              evidence: [
                { path: trajectoryPath, pointer: '/steps/0' },
                { path: trajectoryPath, pointer: '/steps/0/observation/results/0' },
              ],
              verdict: 'ungradable',
            },
            {
              requirement_id: 'report-exists',
              observation: {
                path: '/workspace/outputs/report.json',
                exists: true,
                bytes: reportBytes.length,
                sha256: reportSha256,
              },
              explanation:
                'File exists: expected true, recorded true. File nonempty: expected true, recorded true.',
              evidence: [
                { path: manifestPath, pointer: '/0' },
                { path: 'harbor/steps/task/artifacts/outputs/report.json' },
              ],
              verdict: 'pass',
            },
          ],
        },
        limitations: [
          'Coverage applies to calls retained in agent history; activity omitted from that history cannot be detected.',
          'Coverage and verdicts apply to retained CLI recorder invocations. Direct execution of the underlying binary and entirely missing records cannot be detected by this recorder.',
        ],
      });

      const retained = new Set(
        graded.grade.checks.findings.flatMap((finding) =>
          finding.evidence.map((reference) => reference.path),
        ),
      );
      const missing = (
        await Promise.all(
          [...retained].map(async (path) =>
            (await stat(join(root, path))).isFile() ? null : path,
          ),
        )
      ).filter((path) => path !== null);
      expect(missing).toStrictEqual([]);
    } finally {
      // A timed-out run can leave the container behind despite --rm.
      await execute('docker', ['rm', '--force', container]).catch(() => undefined);
      await execute('docker', ['image', 'rm', '--force', image]).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);
