import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { watchReviewSubmissions } from '../watch-submissions.ts';

test('an unpublished earlier criterion does not block a later one', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'review-watch-submissions-'));
  try {
    const submitted: Array<{ index: number; output: string }> = [];
    await writeFile(join(directory, 'submission-1.json'), 'SECOND');
    let secondSeen!: () => void;
    const secondSubmitted = new Promise<void>((resolve) => {
      secondSeen = resolve;
    });
    const completion = (async () => {
      await secondSubmitted;
      await writeFile(join(directory, 'submission-0.json'), 'FIRST');
      return 'done';
    })();
    const result = await watchReviewSubmissions(
      directory,
      {
        count: 2,
        schema: { type: 'object' },
        onSubmission: (index, output) => {
          submitted.push({ index, output });
          if (index === 1) {
            secondSeen();
          }
          return Promise.resolve();
        },
      },
      completion,
    );
    expect({ result, submitted }).toStrictEqual({
      result: 'done',
      submitted: [
        { index: 1, output: 'SECOND' },
        { index: 0, output: 'FIRST' },
      ],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
