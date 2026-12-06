/**
 * Automatic reviews are scheduled per saved row. Execution-level parent work keeps its
 * `parent:` key; a review keeps an `review:<execution>:<trial>` key so siblings and
 * other executions are not held by its lease or backoff.
 */
const reviewPrefix = 'review:';
const parentPrefix = 'parent:';

export const automaticReviewKey = (executionId: string, trialId: string) =>
  `${reviewPrefix}${executionId}:${trialId}`;

export const automaticReviewExclusions = (keys: Iterable<string>) => {
  const executions: string[] = [];
  const reviews: string[] = [];
  for (const key of keys) {
    if (key.startsWith(parentPrefix)) {
      executions.push(key.slice(parentPrefix.length));
    } else if (key.startsWith(reviewPrefix)) {
      reviews.push(key.slice(reviewPrefix.length));
    }
  }
  return { executions, reviews };
};

export const activeAutomaticReviews = (keys: Iterable<string>) =>
  Array.from(keys).filter((key) => key.startsWith(reviewPrefix)).length;
