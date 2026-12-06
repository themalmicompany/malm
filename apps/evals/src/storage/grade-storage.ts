import { readdir, open, link, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { gradeSchema, type Grade, trialRecordSchema } from '@malm/eval-contracts';
import { readEvidenceJson } from '../evidence/utils/read-evidence-file.ts';
import { durableDirectory, syncDirectory } from './io/atomic-file.ts';
import { errorCode } from '@malm/os-compat';

/** Unique revisions are never overwritten. The final filename appears only after the write completes. */
export const saveGrade = async (directory: string, grade: Grade): Promise<string> => {
  const parsed = gradeSchema.parse(grade);
  const trialId = trialRecordSchema.shape.trial_id.parse(parsed.trial_id);
  const folder = join(directory, 'grades', trialId);
  await durableDirectory(folder);
  const path = join(folder, `${parsed.grade_id}.json`);
  // A revision ID has exactly one writer. Reserve its filename before publishing the completed file.
  const pending = await open(`${path}.pending`, 'wx', 0o600);
  try {
    await pending.writeFile(JSON.stringify(parsed, null, 2));
    await pending.sync();
  } finally {
    await pending.close();
  }
  await link(`${path}.pending`, path);
  await syncDirectory(folder);
  await unlink(`${path}.pending`);
  await syncDirectory(folder);
  return path;
};

/** Read revisions without regrading. Incomplete/corrupt files are reported, not treated as passing. */
export const readGrades = async (
  directory: string,
  trialId: string,
  active: boolean,
  association?: { execution: string | null },
) => {
  const id = trialRecordSchema.shape.trial_id.parse(trialId);
  const folder = join('grades', id);
  const files = await readdir(join(directory, folder)).catch((error) => {
    if (errorCode(error) === 'ENOENT') {
      return [];
    }
    throw new Error(
      `Cannot read grades for trial ${id}. Check permissions on its grades directory; do not delete the retained evidence.`,
    );
  });
  const sources = await Promise.all(
    files
      .filter((file) => file.endsWith('.json'))
      .map((file) => readEvidenceJson(directory, join(folder, file), gradeSchema, active)),
  );
  const valid = sources
    .filter((source) => source.status === 'available')
    .filter(
      (source) => !association || source.data.basis?.task_execution_id === association.execution,
    )
    .sort(
      (a, b) =>
        b.data.created_at.localeCompare(a.data.created_at) ||
        b.data.grade_id.localeCompare(a.data.grade_id),
    );
  return {
    latest: sources.some((source) => source.status !== 'available') ? null : (valid[0] ?? null),
    revisions: sources,
  };
};
