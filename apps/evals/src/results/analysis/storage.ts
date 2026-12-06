import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  savedAnalysisSchema,
  type SavedAnalysis,
  type EvaluationAnalysis,
} from '@malm/eval-contracts';
import { loadAnalystSettings } from './settings.ts';
import { analysisStateSchema } from './analyze.schema.ts';

/** Publish a complete private file without exposing a partial JSON record. */
export const writeAnalysisFile = async (path: string, contents: string) => {
  const pending = `${path}.${randomUUID()}.pending`;
  await writeFile(pending, contents, { flag: 'wx', mode: 0o600 });
  await rename(pending, path);
};

export const readAnalysisState = async (directory: string) => {
  const text = await readFile(join(directory, 'analysis/state.json'), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    },
  );
  return text === null
    ? { latest: null, successful: null }
    : analysisStateSchema.parse(JSON.parse(text));
};

export const readAnalysisRecord = async (directory: string, id: string) => {
  const key = savedAnalysisSchema.shape.analysis_id.parse(id);
  const record = savedAnalysisSchema.parse(
    JSON.parse(await readFile(join(directory, 'analysis', key, 'record.json'), 'utf8')),
  );
  if (record.analysis_id !== key) {
    throw new Error('Analysis record identity mismatch.');
  }
  return record;
};

export const saveAnalysisRecord = async (directory: string, record: SavedAnalysis) => {
  const value = savedAnalysisSchema.parse(record);
  const root = join(directory, 'analysis', value.analysis_id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const state = await readAnalysisState(directory);
  await writeAnalysisFile(join(root, 'record.json'), JSON.stringify(value));
  await writeAnalysisFile(
    join(directory, 'analysis/state.json'),
    JSON.stringify({
      latest: value.analysis_id,
      successful: value.status === 'completed' ? value.analysis_id : state.successful,
    }),
  );
};

/** Results remain usable when optional analysis is missing, invalid or out of date. */
export const readAnalysisView = async (
  directory: string,
  source: string,
): Promise<EvaluationAnalysis> => {
  try {
    const state = await readAnalysisState(directory);
    if (!state.latest) {
      return {
        status: 'unavailable',
        reason: 'Analysis has not been run.',
        result: null,
        last_attempt: null,
      };
    }
    const latest = await readAnalysisRecord(directory, state.latest);
    const successful = state.successful
      ? state.successful === state.latest
        ? latest
        : await readAnalysisRecord(directory, state.successful)
      : null;
    const last_attempt = { analysis_id: latest.analysis_id, status: latest.status };
    if (!successful?.output) {
      return {
        status: latest.status === 'running' ? 'unavailable' : 'failed',
        reason:
          latest.status === 'running'
            ? 'Analysis is unfinished. Check its owner before retrying.'
            : latest.status === 'recovery_required'
              ? 'Reviewer recovery is required before another analysis.'
              : 'Analysis did not complete. Inspect the saved attempt.',
        result: null,
        last_attempt,
      };
    }
    const settings = loadAnalystSettings(
      { kind: successful.reviewer.coding_agent, model: successful.reviewer.model },
      successful.reviewer.reasoning_effort ?? null,
    );
    const matching =
      successful.source_sha256 === source && successful.settings_sha256 === settings.sha256;
    return {
      status: matching ? 'ready' : 'stale',
      reason: !matching
        ? 'Evidence or analyst settings changed. Analyze the saved execution again.'
        : latest.analysis_id !== successful.analysis_id
          ? 'Showing the last matching successful analysis; the newer attempt did not complete.'
          : null,
      result: matching ? successful : null,
      last_attempt,
    };
  } catch {
    return {
      status: 'failed',
      reason: 'Saved analysis is unreadable. Preserve it and inspect the local records.',
      result: null,
      last_attempt: null,
    };
  }
};
