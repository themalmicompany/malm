import type { CallObservations, TaskTrajectory } from './call-observation-helpers.ts';
import type { CallOrdering } from '../../evidence/observations.schema.ts';

export const trajectoryOrdering = (source: TaskTrajectory) => {
  const starts = new Map<string, number[]>();
  const ends = new Map<string, number[]>();
  source.data.steps.forEach((step, index) => {
    for (const call of step.tool_calls ?? []) {
      starts.set(call.tool_call_id, [...(starts.get(call.tool_call_id) ?? []), index]);
    }
    for (const result of step.observation?.results ?? []) {
      if (result.source_call_id) {
        ends.set(result.source_call_id, [...(ends.get(result.source_call_id) ?? []), index]);
      }
    }
  });
  const position = (id: string): CallOrdering | undefined => {
    const start = starts.get(id);
    if (start?.length !== 1 || start[0] === undefined) {
      return undefined;
    }
    const end = ends.get(id);
    const completed =
      end?.length === 1 && end[0] !== undefined && end[0] >= start[0] ? end[0] : null;
    const references = [
      start[0],
      ...(completed !== null && completed !== start[0] ? [completed] : []),
    ].map((index) => ({ path: source.path, pointer: `/steps/${String(index)}` }));
    return {
      scope: source.path,
      basis: 'trace',
      started: start[0] * 2,
      completed: completed === null ? null : completed * 2 + 1,
      evidence: references,
    };
  };
  return position;
};

export const readCallOrdering = (observations: CallObservations, source: TaskTrajectory): void => {
  const position = trajectoryOrdering(source);
  for (const call of [
    ...observations.shell,
    ...observations.mcp,
    ...(observations.native_tools ?? []),
  ]) {
    const ordering = position(call.id);
    if (ordering) {
      call.ordering = [...(call.ordering ?? []), ordering];
    }
  }
  for (const call of observations.cli) {
    const shell = observations.shell.find((entry) => entry.id === call.shell_call_id);
    if (shell?.ordering && call.execution.status === 'known') {
      call.ordering = shell.ordering;
    }
  }
};
