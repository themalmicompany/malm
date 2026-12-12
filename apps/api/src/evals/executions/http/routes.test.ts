import { executionSubmissionSchema } from '@malm/eval-contracts';
import { expect, test } from 'vitest';

const evaluation = '20000000-0000-4000-8000-000000000002';

test('a submission carries only the plan names and rejects a credential field', () => {
  const body = {
    evaluation_id: evaluation,
    request_id: '20000000-0000-4000-8000-000000000004',
    expected_revision: 1,
    input_sha256: 'a'.repeat(64),
    auth: { plans: ['claude-plan', 'chatgpt-plan'] },
  };
  expect(executionSubmissionSchema.safeParse(body).success).toStrictEqual(true);
  // The parsed request is byte-for-byte the accepted body: no credential field
  // or derived Secret name is added anywhere in the submission contract.
  expect(executionSubmissionSchema.parse(body)).toStrictEqual(body);
  for (const auth of [
    { plans: ['claude-plan'], token: 'fake-setup-token' },
    { plans: ['chatgpt-plan'], access_token: 'fake-access-token' },
    { plans: ['claude-plan'], secret_name: 'malm-plan-other' },
    { plans: [] },
    { plans: ['chatgpt-plan', 'chatgpt-plan'] },
    { plans: ['openai-plan'] },
  ]) {
    expect(executionSubmissionSchema.safeParse({ ...body, auth }).success).toStrictEqual(false);
  }
});
