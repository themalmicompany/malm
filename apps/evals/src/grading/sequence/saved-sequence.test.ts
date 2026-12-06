import { expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runRecordSchema,
  trialRecordSchema,
  gradeSchema,
  evalScenarioSchema,
} from '@malm/eval-contracts';
import { candidate, config } from '../../execution/rerun.fixture.ts';
import { harborEvidenceLayout } from '../../evidence/harbor/evidence-layout.ts';
import { gradeTrial } from '../grade-trial.ts';
import { readGradingEvidence } from '../../evidence/read-grade-evidence.ts';
import { saveGrade, readGrades } from '../../storage/grade-storage.ts';
import {
  renderCheckDetails,
  renderCheckEvidence,
} from '../../results/html/components/render-requirement-details.ts';

const tools = ['init', 'setup', 'execute', 'results'];
const scenario = evalScenarioSchema.parse({
  id: 'onboarding',
  prompt: 'Initialize and execute.',
  requirements: [
    ...tools.map((tool) => ({ id: tool, kind: 'mcp', match: { tool }, expect: { success: true } })),
    { id: 'order', kind: 'sequence', steps: tools },
  ],
});

test('saved traces regrade offline, persist exact findings and explain order in reports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-saved-sequence-'));
  const trialId = 'scenario-1-coding-agent-1-repeat-1';
  const harborDirectory = join(root, 'harbor');
  const trajectoryPath = join(harborDirectory, harborEvidenceLayout.taskTrajectory);
  try {
    const run = runRecordSchema.parse({
      execution_id: 'saved-run',
      grading_policy: 'independent-v1',
      evaluation_id: config.evaluation_id,
      status: 'completed',
      created_at: '2026-10-03T12:00:00Z',
      config: {
        ...config,
        agents: [config.agents[1]],
        settings: { repetitions: 1, concurrency: 1 },
        scenarios: [scenario],
      },
      candidate,
      harbor_directory: harborDirectory,
    });
    const trial = trialRecordSchema.parse({
      trial_id: trialId,
      execution_id: run.execution_id,
      scenario_id: scenario.id,
      coding_agent_index: 0,
      repetition: 1,
      status: 'completed',
      harbor_directory: harborDirectory,
    });
    await mkdir(join(root, 'trials', trialId, 'attempts', '1'), { recursive: true });
    await writeFile(join(root, 'execution.json'), JSON.stringify(run));
    await writeFile(
      join(root, 'trials', trialId, 'attempts', '1', 'trial.json'),
      JSON.stringify(trial),
    );
    await mkdir(join(trajectoryPath, '..'), { recursive: true });
    const steps = ['execute', 'init', 'setup', 'results'].map((tool, index) => ({
      step_id: index + 1,
      source: 'agent',
      tool_calls: [{ tool_call_id: tool, function_name: `mcp__inventory__${tool}`, arguments: {} }],
      observation: {
        results: [{ source_call_id: tool, content: 'ok', extra: { tool_result_is_error: false } }],
      },
    }));
    await writeFile(
      trajectoryPath,
      JSON.stringify({ schema_version: '1', session_id: 'saved', steps }),
    );
    const grade = async () => {
      const result = gradeTrial(
        run.execution_id,
        trialId,
        scenario,
        await readGradingEvidence(root, run, trial),
      );
      return { ...result, path: await saveGrade(root, result.grade) };
    };
    const first = await grade();
    const second = await grade();
    expect({ result: first.result, checks: first.grade.checks }).toStrictEqual({
      result: 'failed',
      checks: second.grade.checks,
    });
    const saved = gradeSchema.parse(JSON.parse(await readFile(first.path, 'utf8')));
    expect(saved).toStrictEqual(first.grade);
    const loaded = await readGrades(root, trialId, false);
    expect(loaded.revisions.length).toStrictEqual(2);
    expect(loaded.latest?.data.checks).toStrictEqual(saved.checks);
    const sequence = saved.checks.findings.at(-1);
    expect.assert(sequence);
    expect(sequence.observation).toStrictEqual({
      steps: tools,
      matched_calls: [
        { requirement_id: 'init', kind: 'mcp', call_id: 'init' },
        { requirement_id: 'setup', kind: 'mcp', call_id: 'setup' },
      ],
      blocked_step: 'execute',
    });
    expect(renderCheckDetails(saved.checks.requirements, saved.checks.findings)).toMatch(
      /init → setup → execute → results/u,
    );
    expect(renderCheckEvidence(root, saved.checks.requirements, saved.checks.findings)).toMatch(
      /Ordering unresolved at <code>execute<\/code>/u,
    );
    expect(renderCheckEvidence(root, saved.checks.requirements, saved.checks.findings)).toMatch(
      /\/steps\/0/u,
    );
    await writeFile(
      trajectoryPath,
      JSON.stringify({
        schema_version: '1',
        session_id: 'saved',
        steps: tools.map((tool, index) => ({
          ...steps.find((step) => step.tool_calls[0]?.tool_call_id === tool),
          step_id: index + 1,
        })),
      }),
    );
    const ordered = await grade();
    expect(ordered.result).toStrictEqual('passed');
    expect(ordered.grade.checks.findings.at(-1)?.observation).toStrictEqual({
      steps: tools,
      matched_calls: tools.map((tool) => ({ requirement_id: tool, kind: 'mcp', call_id: tool })),
      blocked_step: null,
    });
    expect(gradeSchema.parse(JSON.parse(await readFile(first.path, 'utf8')))).toStrictEqual(saved);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
