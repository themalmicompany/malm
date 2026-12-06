import { join, relative } from 'node:path';
import { parseJson, type JsonValue } from '@malm/contracts';
import type { EvalAuthMethod, RunError, TrialRecord } from '@malm/eval-contracts';
import { harborEvidenceLayout } from '../../evidence/harbor/evidence-layout.ts';
import { readArtifact, resolveEvidencePath } from '../../evidence/utils/read-evidence-file.ts';
import { evalErrors } from '../../execution/errors.ts';
import {
  codexErrorEventSchema,
  codexErrorInfoSchema,
  planModelRejectionSchema,
} from './interruption.schema.ts';

const CODEX_OUTPUT = 'codex.txt';

// These patterns run only on Codex's final `turn.failed` event. Harbor's exception
// message and exception_type are not used: both are derived from the full agent
// stdout, which embeds the scenario prompt and the target's own output.
// A bare "refresh token" mention or an "exceeded retry limit" without 429 is not
// enough to call the plan interrupted.
const SESSION_INVALID_TEXT =
  /(?:access token could not be refreshed|log out and sign in again|unexpected status 401\b)/iu;
const USAGE_LIMIT_TEXT = /(?:\b429\b|too many requests|usage limit|rate limit|quota exceeded)/iu;

type CodexErrorEvent = {
  message: string;
  codexErrorInfo?: JsonValue;
};

/**
 * A plan model rejection is the provider's JSON error embedded in the final
 * `turn.failed` message. Only its structured `code` or `subreason` decides, so a
 * plain 400 without either field stays unclassified.
 */
const classifyModelRejection = (message: string, executionId: string): RunError | null => {
  let value: JsonValue;
  try {
    value = parseJson(message);
  } catch {
    return null;
  }
  const rejection = planModelRejectionSchema.safeParse(value);
  if (!rejection.success) {
    return null;
  }
  const { code, subreason } = rejection.data.error;
  return code === 'model_not_found' || subreason === 'model_not_in_accessible_catalog'
    ? evalErrors.planModelUnavailable(executionId)
    : null;
};

const classifyText = (text: string, executionId: string): RunError | null => {
  if (SESSION_INVALID_TEXT.test(text)) {
    return evalErrors.planSessionInvalid(executionId);
  }
  if (USAGE_LIMIT_TEXT.test(text)) {
    return evalErrors.planUsageLimit(executionId);
  }
  return null;
};

const classifyErrorInfo = (value: JsonValue | undefined, executionId: string): RunError | null => {
  const parsed = codexErrorInfoSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  if (typeof parsed.data === 'string') {
    if (parsed.data === 'unauthorized') {
      return evalErrors.planSessionInvalid(executionId);
    }
    return evalErrors.planUsageLimit(executionId);
  }
  for (const detail of Object.values(parsed.data)) {
    if (detail.http_status_code === 401) {
      return evalErrors.planSessionInvalid(executionId);
    }
    if (detail.http_status_code === 429) {
      return evalErrors.planUsageLimit(executionId);
    }
  }
  return null;
};

/** Codex's final `turn.failed` event decides the interruption. */
const classifyCodexEvent = (event: CodexErrorEvent, executionId: string): RunError | null =>
  classifyErrorInfo(event.codexErrorInfo, executionId) ??
  classifyModelRejection(event.message, executionId) ??
  classifyText(event.message, executionId);

const readLastCodexErrorEvent = async (
  directory: string,
  trialPath: string,
): Promise<CodexErrorEvent | null> => {
  const source = await readArtifact(
    directory,
    join(trialPath, harborEvidenceLayout.taskAgentDirectory, CODEX_OUTPUT),
  );
  if (source.status !== 'available') {
    return null;
  }
  let latest: CodexErrorEvent | null = null;
  for (const line of source.data.toString('utf8').split('\n')) {
    if (!line.trim()) {
      continue;
    }
    let value: JsonValue;
    try {
      value = parseJson(line);
    } catch {
      // Codex writes connection diagnostics around the JSON events.
      continue;
    }
    const record = codexErrorEventSchema.safeParse(value);
    if (!record.success) {
      continue;
    }
    const codexErrorInfo = record.data.error?.codex_error_info ?? record.data.codex_error_info;
    latest = {
      message: record.data.error?.message ?? record.data.message ?? '',
      ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }),
    };
  }
  return latest;
};

/**
 * Read an interruption only from plan evidence. API-key executions keep their existing
 * provider-error behavior and never fall back to a plan or vice versa.
 */
export const readTrialInterruption = async (
  directory: string,
  trial: TrialRecord,
  authMethod: EvalAuthMethod,
): Promise<RunError | null> => {
  if (authMethod !== 'chatgpt-plan' || trial.status !== 'failed' || !trial.harbor_directory) {
    return null;
  }
  const trialPath = relative(directory, trial.harbor_directory);
  try {
    await resolveEvidencePath(directory, trialPath);
  } catch {
    return null;
  }
  const event = await readLastCodexErrorEvent(directory, trialPath);
  return event ? classifyCodexEvent(event, trial.execution_id) : null;
};
