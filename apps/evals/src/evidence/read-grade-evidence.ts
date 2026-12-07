import { join, relative } from 'node:path';
import type { EvalRunRecord, TrialRecord } from '@malm/eval-contracts';
import { gradingObservationsSchema, type GradingObservations } from './observations.schema.ts';
import { harborEvidenceLayout } from './harbor/evidence-layout.ts';
import { readCallObservations } from '../agents/read-call-observations.ts';
import { readFileObservations } from './harbor/read-file-observations.ts';
import { readCliInvocations } from './cli-recorder/read-cli-invocations.ts';

/** Assemble task-phase facts from retained evidence. Debrief actions never enter grading. */
export const readGradingEvidence = async (
  directory: string,
  execution: EvalRunRecord,
  trial: TrialRecord,
): Promise<GradingObservations> => {
  const scenario = execution.config.scenarios.find((entry) => entry.id === trial.scenario_id);
  const agent = execution.config.agents[trial.coding_agent_index];
  if (trial.execution_id !== execution.execution_id || !scenario || !agent) {
    throw new Error(
      'Trial identity does not match the saved execution configuration. Preserve the records and correct their association before grading.',
    );
  }
  if (!trial.harbor_directory) {
    return gradingObservationsSchema.parse({
      shell: [],
      cli: [],
      mcp: [],
      files: [],
      call_coverage: 'unavailable',
      call_count_evidence: [],
      limitations: ['This trial has no recorded runtime evidence directory.'],
    });
  }
  const root = relative(directory, trial.harbor_directory);
  const active = trial.status === 'running' || trial.status === 'queued';
  const [calls, files] = await Promise.all([
    readCallObservations(
      directory,
      join(root, harborEvidenceLayout.taskTrajectory),
      execution.config.interface,
      active,
      agent.kind,
      execution.candidate,
    ),
    readFileObservations(
      directory,
      join(root, harborEvidenceLayout.taskArtifacts),
      scenario.requirements ?? [],
      execution.candidate.runtime.working_directory,
      active,
    ),
  ]);
  const interfaceValue = execution.config.interface;
  const cliCommands =
    interfaceValue.kind === 'cli'
      ? interfaceValue.command
      : interfaceValue.kind === 'plugin'
        ? (interfaceValue.commands ?? [])
        : [];
  const recorded = cliCommands.length
    ? await readCliInvocations(
        directory,
        join(root, harborEvidenceLayout.taskAgentDirectory, 'cli-invocations'),
        cliCommands,
        active,
      )
    : null;
  const completed = trial.status === 'completed';
  // The recorder is authoritative for a completed trial: a shell command can be
  // shadowed or its own trajectory rewritten, while the wrapper's retained
  // invocation cannot. A missing or unreadable recorder directory for a
  // completed trial is a recorder or setup fault, so grade closed rather than
  // trust the candidate's trajectory.
  if (completed && cliCommands.length && (recorded === null || recorded.missing)) {
    throw new Error(
      'CLI_RECORDER_EVIDENCE_MISSING: The completed trial has no readable CLI recorder evidence. The recorder is authoritative for a completed trial; preserve the trial evidence and repair the recorder setup before grading.',
    );
  }
  // A failed or stopped trial may legitimately have no recorder invocation, so
  // its retained shell evidence remains a fallback. The shell text output fix is
  // confined to that path and never widens trust for a completed trial.
  const recorder = completed ? recorded : recorded?.calls.length ? recorded : null;
  return gradingObservationsSchema.parse({
    ...calls,
    // A stopped trial may have a readable but unfinished call ledger.
    ...((execution.config.interface.kind === 'mcp-stdio' ||
      execution.config.interface.kind === 'mcp-http' ||
      execution.config.interface.kind === 'plugin') &&
    trial.status !== 'completed' &&
    calls.call_coverage === 'complete'
      ? { call_coverage: 'partial' as const }
      : {}),
    ...(recorder
      ? {
          cli: recorder.calls,
          call_coverage:
            completed &&
            (execution.config.interface.kind === 'cli' || calls.call_coverage === 'complete')
              ? recorder.coverage
              : 'partial',
        }
      : recorded && !completed
        ? { call_coverage: 'partial' as const }
        : {}),
    files,
    call_count_evidence: [
      { path: join(root, harborEvidenceLayout.taskTrajectory), pointer: '/steps' },
      ...calls.mcp.flatMap((call) => call.evidence),
      ...(calls.native_tools ?? []).flatMap((call) => call.evidence),
    ],
    limitations: [
      ...(recorder && execution.config.interface.kind === 'cli' ? [] : calls.limitations),
      ...(recorded?.limitations ?? []),
      ...files.flatMap((file) => (file.limitation ? [`${file.path}: ${file.limitation}`] : [])),
    ],
  });
};
