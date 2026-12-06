import { recordedOutputSchema, type CallObservations } from './call-observation-helpers.schema.ts';

export type { CallObservations, TaskTrajectory } from './call-observation-helpers.schema.ts';

export const parseRecordedOutput = (text: string | undefined) => {
  if (text === undefined) {
    return { output: null, text_output: null, json_valid: null, output_complete: false };
  }
  if (/tokens truncated|output truncated|output has been truncated/iu.test(text)) {
    return { output: null, text_output: null, json_valid: null, output_complete: false };
  }
  try {
    return {
      output: recordedOutputSchema.parse(JSON.parse(text)),
      text_output: text,
      json_valid: true,
      output_complete: true,
    };
  } catch {
    return { output: text, text_output: text, json_valid: false, output_complete: true };
  }
};

export const emptyCallObservations = (): CallObservations => ({
  shell: [],
  cli: [],
  mcp: [],
  call_coverage: 'partial',
  limitations: [
    'Coverage applies to calls retained in agent history; activity omitted from that history cannot be detected.',
  ],
});
