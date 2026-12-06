import { join, relative } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { vi } from 'vitest';
import { canonicalJson, toJsonValue } from '@malm/contracts';
import {
  controllerSavedGradeInvocationSchema,
  controllerSavedGradeReplySchema,
  controllerSavedTrialCheckpointSchema,
} from '@malm/eval-contracts';
import { gradeAssignedTrials } from '../../apps/evals/src/grading/assigned/grade.ts';

/**
 * Replace the installed-runtime and child-pod boundaries. The saved-work planner,
 * PostgreSQL transfers, object-store staging, grading and persistence stay real.
 */
const host = vi.hoisted(() => ({
  pinnedRuntime: vi.fn(),
  runChild: vi.fn(),
  confirmStopped: vi.fn(),
}));

vi.mock(import('../../apps/api/src/evals/executions/controller/release.ts'), async (original) => ({
  ...(await original()),
  pinnedControllerRuntime: host.pinnedRuntime,
}));

vi.mock(
  import('../../apps/api/src/evals/executions/controller/runtime/child-pod.ts'),
  async (original) => ({
    ...(await original()),
    childHostProof: host.confirmStopped,
  }),
);

vi.mock(
  import('../../apps/api/src/evals/executions/controller/runtime/child.ts'),
  async (original) => ({
    ...(await original()),
    runBoundedChild: host.runChild,
  }),
);

const proof = (unit: string) => ({
  kind: 'pod' as const,
  protocol: 'controller_child_pod_v1' as const,
  unit,
  pods: [],
  node_runtime_absent: true as const,
  workspace_absent: true as const,
  observed_at: new Date().toISOString(),
});

host.pinnedRuntime.mockImplementation((config: unknown) =>
  Promise.resolve({
    runtime: config,
    manifest: { files: { 'dist/controller-grade.js': {} } },
  }),
);
host.confirmStopped.mockImplementation((_config: unknown, unit: string) =>
  Promise.resolve(proof(unit)),
);

/** Deterministic grade child: run the real assigned grader, then write its saved checkpoint. */
host.runChild.mockImplementation(
  async (
    _config: unknown,
    input: { entry: string; directory: string; invocation: object },
    signal: AbortSignal,
  ) => {
    if (input.entry !== 'controller-grade.js') {
      throw new Error(`Unexpected controller child: ${input.entry}`);
    }
    const invocation = controllerSavedGradeInvocationSchema.parse(input.invocation);
    const attempt = invocation.source.attempts[0];
    if (!attempt) {
      throw new Error('Saved grade fixture has no attempt.');
    }
    const records = new Map(invocation.source.files.map((file) => [file.path, file]));
    const execution = records.get('execution.json');
    const trial = records.get(attempt.record);
    if (!execution || !trial) {
      throw new Error('Saved grade fixture lacks its frozen records.');
    }
    const [result] = await gradeAssignedTrials(
      input.directory,
      {
        execution_id: invocation.scope.execution_id,
        execution_sha256: execution.sha256,
        trials: [
          {
            trial_id: invocation.revision.trial_id,
            attempt: invocation.revision.attempt,
            trial_sha256: trial.sha256,
            grade_id: invocation.revision.grade_id,
            created_at: invocation.revision.created_at,
            ...(attempt.judge_state ? { judge_state: attempt.judge_state } : {}),
          },
        ],
      },
      signal,
    );
    if (!result) {
      throw new Error('Saved grade fixture produced no grade.');
    }
    const grade = await readFile(result.path);
    const file = {
      path: relative(input.directory, result.path),
      bytes: grade.length,
      sha256: result.sha256,
    };
    const manifest = controllerSavedTrialCheckpointSchema.parse({
      ...invocation.scope,
      protocol: 'controller_saved_trial_v1',
      action: 'grade',
      source_checkpoint: invocation.source_checkpoint,
      source: invocation.source,
      attempt: { ...attempt, grade: file.path },
      files: [...invocation.source.files, file],
    });
    const body = canonicalJson(toJsonValue(manifest));
    const path = join(input.directory, 'saved-grading.json');
    await writeFile(path, body.bytes, { mode: 0o600 });
    return {
      code: 0,
      stdout: JSON.stringify(
        controllerSavedGradeReplySchema.parse({
          path,
          sha256: body.hash,
          bytes: body.bytes.length,
          resources: {
            memory_max: '1879048192',
            swap_max: '0',
            pids_max: '256',
            cpu_max: '100000 100000',
            memory_peak: '1048576',
          },
        }),
      ),
      stderr: '',
    };
  },
);

export const savedReviewChildExecutions = () => host.runChild.mock.calls.length;
