import { describe } from 'vitest';
import { dbUrl } from '../../support/disposable-postgres.fixture.ts';
import { acceptedSubmissionTests } from './submission-acceptance.fixture.ts';
import { rejectedSubmissionTests } from './submission-rejection.fixture.ts';
import { useSubmissionServer } from './submission.fixture.ts';

describe.skipIf(!dbUrl)('CLI submission through HTTP and PostgreSQL', () => {
  const server = useSubmissionServer();
  rejectedSubmissionTests(server, acceptedSubmissionTests(server));
});
