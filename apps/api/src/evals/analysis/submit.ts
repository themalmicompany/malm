import { ApiError } from '@malm/contracts';

const sourceChanged = () =>
  new ApiError(
    409,
    'ANALYSIS_SOURCE_STALE',
    'Evidence changed. Preview again; no analysis was submitted.',
  );

/**
 * Whether a finalized controller report exists for the execution. A running or unacknowledged
 * execution has no finalized report: the results reader reports that as an unavailable checkpoint
 * (a present `controller_action` or prepared image) or as a missing saved baseline. Both mean
 * "no report" here; any other failure keeps its own meaning.
 */
export const finalizedReportExists = async (read: () => Promise<unknown>): Promise<boolean> => {
  try {
    return (await read()) !== null;
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.code === 'TRIAL_CHECKPOINT_UNAVAILABLE' || error.code === 'NOT_FOUND')
    ) {
      return false;
    }
    throw error;
  }
};

/**
 * Decide the fresh ready submit's source error before storing it. A changed digest is stale when
 * the execution has no finalized report; when one does, the finalized lookup's original error
 * keeps its existing meaning.
 */
export const readySourceError = async (
  readySha256: string,
  baselineSha256: string,
  probe: () => Promise<boolean>,
  unavailable: ApiError | undefined,
): Promise<ApiError | null> => {
  if (readySha256 === baselineSha256) {
    return null;
  }
  return (await probe()) ? (unavailable ?? sourceChanged()) : sourceChanged();
};
