import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { jsonValueSchema, enoentErrorSchema } from './read-cli-invocations.schema.ts';
import type { CliObservation } from '../observations.schema.ts';
import {
  resolveEvidencePath,
  readEvidenceJson,
  readArtifact,
} from '../utils/read-evidence-file.ts';
import { cliInvocationSchema } from './invocation.schema.ts';

/** Records replace shell-derived calls as a set; merging both would double-count invocations. */
export const readCliInvocations = async (
  directory: string,
  path: string,
  command: string | string[],
  active: boolean,
) => {
  let names: string[];
  try {
    names = await readdir(await resolveEvidencePath(directory, path));
  } catch (error) {
    if (enoentErrorSchema.safeParse(error).success) {
      return {
        calls: [],
        limitations: [
          'The completed task produced no CLI recorder invocation files, so zero wrapper invocations were observed.',
        ],
        coverage: active ? ('partial' as const) : ('complete' as const),
        missing: true,
      };
    }
    return null;
  }
  const calls: CliObservation[] = [];
  // Completeness describes the retained recorder set, not processes that bypassed the wrapper.
  let complete = !active;
  const limitations = [
    'Coverage and verdicts apply to retained CLI recorder invocations. Direct execution of the underlying binary and entirely missing records cannot be detected by this recorder.',
  ];
  const orphaned = names.filter(
    (name) =>
      name.endsWith('.tmp') ||
      (/\.(stdout|stderr)$/u.test(name) &&
        !names.includes(name.replace(/\.(stdout|stderr)$/u, '.json'))),
  );
  if (orphaned.length) {
    complete = false;
    limitations.push('CLI recording contains unfinished or orphaned invocation files.');
  }
  for (const name of names.filter((name) => name.endsWith('.json')).sort()) {
    const metadataPath = join(path, name);
    const record = await readEvidenceJson(directory, metadataPath, cliInvocationSchema, active);
    if (
      record.status !== 'available' ||
      !(Array.isArray(command) ? command : [command]).includes(record.data.command[0] ?? '') ||
      name !== `${record.data.id}.json`
    ) {
      complete = false;
      limitations.push(`CLI invocation record ${name} is unavailable or invalid.`);
      continue;
    }
    const value = record.data;
    const stdoutPath = join(path, `${value.id}.stdout`);
    const stdout = await readArtifact(directory, stdoutPath, active);
    const stderrPath = join(path, `${value.id}.stderr`);
    const stderr = await readArtifact(directory, stderrPath, active);
    const known = value.pid !== null;
    const outputComplete =
      known && value.finished_at !== null && value.error === null && stdout.status === 'available';
    if (!outputComplete || value.exit_code === null || stderr.status !== 'available') {
      complete = false;
    }
    const stdoutText = known && stdout.status === 'available' ? stdout.data.toString('utf8') : null;
    const textOutput =
      stdoutText !== null && stderr.status === 'available'
        ? [stdoutText, stderr.data.toString('utf8')].join('\n')
        : null;
    let output: CliObservation['output'] = stdoutText;
    let jsonValid: boolean | null = null;
    if (outputComplete && typeof output === 'string') {
      try {
        output = jsonValueSchema.parse(JSON.parse(output));
        jsonValid = true;
      } catch {
        jsonValid = false;
      }
    }
    calls.push({
      id: value.id,
      source: 'recorder',
      shell_call_id: null,
      source_start: 0,
      source_end: 0,
      timestamp: value.started_at,
      ...(value.ordering
        ? {
            ordering: [
              {
                scope: path,
                basis: 'clock',
                started: value.ordering.started,
                completed:
                  value.finished_at !== null && known && value.error === null
                    ? value.ordering.completed
                    : null,
                evidence: [{ path: metadataPath }],
              },
            ],
          }
        : {}),
      command: value.command,
      arguments: value.command.slice(1),
      execution: known
        ? { status: 'known' }
        : { status: 'unknown', reason: value.error ?? 'Launch failed.' },
      exit_code: known ? value.exit_code : null,
      exit_attribution:
        known && value.exit_code !== null
          ? { status: 'known' }
          : {
              status: 'unknown',
              reason: value.signal
                ? `Terminated by ${value.signal}.`
                : 'No process exit was retained.',
            },
      output,
      text_output: textOutput,
      output_complete: outputComplete,
      json_valid: jsonValid,
      output_attribution:
        known && stdout.status === 'available'
          ? { status: 'known' }
          : {
              status: 'unknown',
              reason: 'Recorded stdout or confirmed process start is unavailable.',
            },
      evidence: [{ path: metadataPath }, { path: stdoutPath }, { path: stderrPath }],
    });
    if (!outputComplete || value.exit_code === null || stderr.status !== 'available') {
      limitations.push(`Invocation ${value.id} has incomplete output or execution evidence.`);
    }
  }
  calls.sort(
    (a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? '') || a.id.localeCompare(b.id),
  );
  return {
    calls,
    limitations,
    coverage: complete ? ('complete' as const) : ('partial' as const),
    missing: false,
  };
};
