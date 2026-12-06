import {
  isMcpInterface,
  type EvalInterface,
  type PreparedEvalCandidate,
} from '@malm/eval-contracts';
import type { GradingObservations } from '../evidence/observations.schema.ts';
import { readHarborTrajectory } from '../evidence/harbor/read-harbor-evidence.ts';
import { readCodexCallObservations } from './codex/read-call-observations.ts';
import { readClaudeCallObservations } from './claude/read-call-observations.ts';
import { readOpenCodeCallObservations } from './opencode/read-call-observations.ts';
import { interpretShellSubmissions } from './shared/interpret-shell-submissions.ts';
import { readCallOrdering } from './shared/read-call-ordering.ts';
import { emptyCallObservations } from './shared/call-observation-helpers.ts';
import { failedMcpBatchSchema } from './shared/call-observation-helpers.schema.ts';

/** Read Harbor once, then delegate interpretation to the selected agent. */
export const readCallObservations = async (
  directory: string,
  path: string,
  target: EvalInterface,
  active: boolean,
  agent: string,
  candidate?: PreparedEvalCandidate,
): Promise<
  Pick<
    GradingObservations,
    'shell' | 'cli' | 'mcp' | 'native_tools' | 'call_coverage' | 'limitations'
  >
> => {
  const source = await readHarborTrajectory(directory, path, active);
  if (source.status === 'available') {
    const reader =
      agent === 'codex'
        ? () => readCodexCallObservations(directory, path, target, source)
        : agent === 'claude'
          ? () => readClaudeCallObservations(directory, target, source)
          : agent === 'opencode'
            ? () =>
                readOpenCodeCallObservations(
                  directory,
                  target,
                  source,
                  candidate?.kind === 'plugin' ? candidate.inspection.mcp_servers : [],
                )
            : null;
    if (reader) {
      const observations = await reader();
      for (const call of observations.mcp) {
        if (call.output_complete && failedMcpBatchSchema.safeParse(call.output).success) {
          call.success = false;
        }
      }
      if (candidate?.kind === 'plugin') {
        for (const call of observations.mcp) {
          const logical = candidate.inspection.mcp_servers.find(
            (name) => call.server === `plugin_${candidate.identity.name}_${name}`,
          );
          if (logical) {
            call.server = logical;
          }
        }
        observations.mcp = observations.mcp.filter((call) =>
          candidate.inspection.mcp_servers.includes(call.server),
        );
      }
      const interpreted = await interpretShellSubmissions(
        observations,
        target.kind === 'cli' ? target.command : null,
      );
      readCallOrdering(interpreted, source);
      // Codex checks native task-turn coverage because exec may contain nested
      // MCP calls absent from Harbor. Never overwrite that reader's uncertainty.
      // CLI coverage comes from its executable wrapper instead of shell history.
      return {
        ...interpreted,
        call_coverage:
          isMcpInterface(target) && !active && agent !== 'codex'
            ? 'complete'
            : active
              ? 'partial'
              : interpreted.call_coverage,
      };
    }
  }

  return {
    ...emptyCallObservations(),
    call_coverage: 'unavailable',
    limitations: [
      source.status !== 'available'
        ? `Task trajectory is ${source.status}: ${source.reason}.`
        : `Call observations for ${agent} have not been verified yet. Native evidence is retained.`,
    ],
  };
};
